using System.Net;
using AiMusicWorkstation.Infrastructure.ExternalServices;
using AiMusicWorkstation.Domain.Entities;
using AiMusicWorkstation.Domain.Repositories;
using Microsoft.AspNetCore.Mvc;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.IO;
using Microsoft.AspNetCore.Authorization;
using System.Security.Claims;
using AiMusicWorkstation.Api.Models;

namespace AiMusicWorkstation.Api.Controllers;

[Authorize]
[ApiController]
[Route("api/[controller]")]
public class AnalysisController : ControllerBase
{
    private static readonly HashSet<string> AudioProxyResponseHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "Accept-Ranges",
        "Content-Range",
        "Content-Length",
        "Content-Type",
        "ETag",
        "Last-Modified"
    };

    private readonly PythonEngineClient _client;
    private readonly ILibraryRepository _repository;
    private readonly ILogger<AnalysisController> _logger;

    public AnalysisController(
        PythonEngineClient client,
        ILibraryRepository repository,
        ILogger<AnalysisController> logger)
    {
        _client = client ?? throw new ArgumentNullException(nameof(client));
        _repository = repository ?? throw new ArgumentNullException(nameof(repository));
        _logger = logger ?? throw new ArgumentNullException(nameof(logger));
    }

    private Guid? GetUserId()
    {
        var sub = User.FindFirstValue(ClaimTypes.NameIdentifier) ?? User.FindFirstValue("sub");
        if (Guid.TryParse(sub, out var userId))
        {
            return userId;
        }
        return null;
    }

    // GET /api/analysis/health
    [AllowAnonymous]
    [HttpGet("health")]
    public async Task<IActionResult> Health()
    {
        bool healthy = await _client.IsHealthyAsync();
        return Ok(new { status = healthy ? "ok" : "error" });
    }

    // POST /api/analysis/analyze
    [HttpPost("analyze")]
    public async Task<IActionResult> Analyze([FromForm] IFormFile file)
    {
        if (file == null)
            return BadRequest(new { status = "error", message = "File missing" });

        string response = await _client.AnalyzeAsync(file);
        JsonNode? parsed;
        try
        {
            parsed = JsonNode.Parse(response);
        }
        catch (JsonException)
        {
            return Content(response, "application/json");
        }

        if (parsed is not JsonObject result || ReadText(result, "status") != "success")
            return Content(response, "application/json");

        result.Remove("project_id");
        var userId = GetUserId();
        if (!userId.HasValue || userId == Guid.Empty)
        {
            result["save_status"] = "not_saved";
        }
        else if (!ReadNumber(result, "bpm", out double bpm) ||
                 ReadText(result, "key") is not { } key ||
                 !ReadNumber(result, "duration_seconds", out double durationSeconds) ||
                 durationSeconds >= TimeSpan.MaxValue.TotalSeconds ||
                 result["time_signature"] is not JsonValue signature ||
                 !signature.TryGetValue<int>(out int timeSignature) ||
                 timeSignature <= 0 ||
                 ReadText(result, "original_path") is not { } originalPath)
        {
            result["save_status"] = "incomplete";
        }
        else
        {
            var project = new SongProject
            {
                Title = ReadText(result, "title") ?? Path.GetFileNameWithoutExtension(file.FileName),
                Artist = ReadText(result, "artist") ?? "Local Upload",
                Bpm = bpm,
                Key = key,
                StemsPath = ReadText(result, "stems_path") ?? "",
                OriginalPath = originalPath,
                Duration = TimeSpan.FromSeconds(durationSeconds),
                TimeSignature = timeSignature,
                BpmSource = DataSource.Analysis,
                KeySource = DataSource.Analysis,
                TimeSigSource = DataSource.Analysis,
                UserId = userId
            };

            try
            {
                await _repository.AddAsync(project, HttpContext.RequestAborted);
                await _repository.SaveAsync(HttpContext.RequestAborted);
                result["save_status"] = "saved";
                result["project_id"] = project.Id;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // Exception messages can contain connection details or values from a project.
                _logger.LogError("Could not save an analyzed project. TraceId: {TraceId}; ErrorType: {ErrorType}",
                    HttpContext.TraceIdentifier, ex.GetType().Name);
                result["save_status"] = "failed";
            }
        }

        return Content(result.ToJsonString(), "application/json");
    }

    private static string? ReadText(JsonObject result, string name) =>
        result[name] is JsonValue value &&
        value.TryGetValue<string>(out string? text) &&
        !string.IsNullOrWhiteSpace(text) ? text : null;

    private static bool ReadNumber(JsonObject result, string name, out double number)
    {
        number = 0;
        return result[name] is JsonValue value &&
               value.TryGetValue<double>(out number) &&
               double.IsFinite(number) && number > 0;
    }

    // POST /api/analysis/analyze-only
    [HttpPost("analyze-only")]
    public async Task<IActionResult> AnalyzeOnly([FromForm] IFormFile file)
    {
        if (file == null)
            return BadRequest(new { status = "error", message = "File missing" });

        string response = await _client.ReAnalyzeAsync(file);
        return Content(response, "application/json");
    }

    // POST /api/analysis/structure
    [HttpPost("structure")]
    public async Task<IActionResult> Structure([FromBody] StructureRequest request)
    {
        if (request == null)
            return BadRequest(new { status = "error", message = "Payload missing" });

        // Try to find the file path if it's missing but we have a projectId
        var filePath = request.filePath;
        if (string.IsNullOrEmpty(filePath) && !string.IsNullOrEmpty(request.projectId))
        {
            var userId = GetUserId();
            var project = await _repository.GetByIdAsync(request.projectId, userId);
            if (project != null && !string.IsNullOrEmpty(project.OriginalPath))
            {
                filePath = project.OriginalPath;
            }
        }

        // Create the payload for Python Engine
        var pythonRequest = new
        {
            artist = request.artist,
            title = request.title,
            duration = request.duration,
            file_path = filePath
        };

        string response = await _client.GetStructureAsync(pythonRequest);
        return Content(response, "application/json");
    }

    // POST /api/analysis/start-structure-job
    [HttpPost("start-structure-job")]
    public async Task<IActionResult> StartStructureJob([FromBody] StructureRequest request)
    {
        if (request == null)
            return BadRequest(new { status = "error", message = "Payload missing" });

        var filePath = request.filePath;
        if (string.IsNullOrEmpty(filePath) && !string.IsNullOrEmpty(request.projectId))
        {
            var userId = GetUserId();
            var project = await _repository.GetByIdAsync(request.projectId, userId);
            if (project != null && !string.IsNullOrEmpty(project.OriginalPath))
            {
                filePath = project.OriginalPath;
            }
        }

        var pythonRequest = new
        {
            artist = request.artist,
            title = request.title,
            duration = request.duration,
            file_path = filePath
        };

        string response = await _client.StartStructureJobAsync(pythonRequest);
        return Content(response, "application/json");
    }

    private static bool IsAudioPath(string path)
    {
        if (string.IsNullOrEmpty(path) || path.Length > 1024) return false;
        foreach (var segment in path.Split('/'))
        {
            if (segment.Length is 0 or > 255 || segment.EndsWith('.') ||
                !segment.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '.'))
                return false;
        }
        return Path.GetExtension(path).ToLowerInvariant() is
            ".mp3" or ".wav" or ".m4a" or ".mp4" or ".ogg" or ".flac" or ".webm"
            or ".aac" or ".opus" or ".aif" or ".aiff" or ".wma";
    }

    // GET /api/analysis/audio/{path}
    [AllowAnonymous]
    [HttpGet("audio/{*path}")]
    public async Task<IActionResult> GetAudio(
        string path,
        [FromServices] PythonEngineConfig config,
        [FromServices] IHttpClientFactory clientFactory,
        [FromServices] IConfiguration configuration)
    {
        // Legacy local player uses a native <audio> element; hosted media must use
        // the owner-verified private asset route, not a path on the Python host.
        if (!configuration.GetValue<bool>("LocalMode") ||
            HttpContext.Connection.RemoteIpAddress is not { } address ||
            !IPAddress.IsLoopback(address) ||
            !Uri.TryCreate(config.BaseUrl, UriKind.Absolute, out var upstream) ||
            !upstream.IsLoopback || upstream.Scheme is not ("http" or "https") ||
            upstream.UserInfo.Length != 0 || upstream.Query.Length != 0 ||
            upstream.Fragment.Length != 0 || !IsAudioPath(path))
        {
            return NotFound();
        }

        using var client = clientFactory.CreateClient("LocalAudio");
        using var upstreamRequest = new HttpRequestMessage(
            HttpMethod.Get,
            $"{config.BaseUrl.TrimEnd('/')}/audio/{path}");

        CopyRequestHeader("Range", upstreamRequest);
        CopyRequestHeader("If-Range", upstreamRequest);

        using var upstreamResponse = await client.SendAsync(
            upstreamRequest,
            HttpCompletionOption.ResponseHeadersRead,
            HttpContext.RequestAborted);

        Response.StatusCode = (int)upstreamResponse.StatusCode;
        CopyResponseHeaders(upstreamResponse.Headers);
        CopyResponseHeaders(upstreamResponse.Content.Headers);

        await using var upstreamStream = await upstreamResponse.Content.ReadAsStreamAsync(HttpContext.RequestAborted);
        await upstreamStream.CopyToAsync(Response.Body, HttpContext.RequestAborted);
        return new EmptyResult();
    }

    private void CopyRequestHeader(string headerName, HttpRequestMessage upstreamRequest)
    {
        if (Request.Headers.TryGetValue(headerName, out var values))
        {
            upstreamRequest.Headers.TryAddWithoutValidation(headerName, values.ToArray());
        }
    }

    private void CopyResponseHeaders(IEnumerable<KeyValuePair<string, IEnumerable<string>>> headers)
    {
        foreach (var header in headers)
        {
            if (AudioProxyResponseHeaders.Contains(header.Key))
            {
                Response.Headers[header.Key] = header.Value.ToArray();
            }
        }
    }

    [HttpGet("project/{id}")]
    public async Task<IActionResult> GetProjectAnalysis(string id)
    {
        var userId = GetUserId();
        var project = await _repository.GetByIdAsync(id, userId);
        if (project == null)
        {
            return NotFound(new { status = "error", message = "Project not found." });
        }

        return Ok(SavedSongProjectMapper.Map(project, _logger));
    }

    [HttpPatch("/api/songs/{id}/structure")]
    public async Task<IActionResult> UpdateStructure(string id, [FromBody] UpdateStructureRequest request)
    {
        var userId = GetUserId();
        var project = await _repository.GetByIdAsync(id, userId);
        if (project == null)
        {
            return NotFound(new { status = "error", message = "Project not found." });
        }

        project.Sections = JsonSerializer.Serialize(request.sections);
        project.SectionsSource = DataSource.Analysis; // Or a new source if we want to distinguish user edits

        await _repository.UpdateAsync(project);
        await _repository.SaveAsync();

        return Ok(new { status = "success" });
    }

    [HttpPatch("/api/songs/{id}/lyrics")]
    public async Task<IActionResult> UpdateLyrics(string id, [FromBody] UpdateLyricsRequest request)
    {
        var userId = GetUserId();
        var project = await _repository.GetByIdAsync(id, userId);
        if (project == null)
        {
            return NotFound(new { status = "error", message = "Project not found." });
        }

        project.Lyrics = JsonSerializer.Serialize(request.lyrics);
        project.LyricsSource = DataSource.Analysis;

        await _repository.UpdateAsync(project);
        await _repository.SaveAsync();

        return Ok(new { status = "success" });
    }

    [HttpPatch("/api/songs/{id}/chords")]
    public async Task<IActionResult> UpdateChords(string id, [FromBody] UpdateChordsRequest request)
    {
        var userId = GetUserId();
        var project = await _repository.GetByIdAsync(id, userId);
        if (project == null)
        {
            return NotFound(new { status = "error", message = "Project not found." });
        }

        project.Chords = JsonSerializer.Serialize(request.chords);
        project.ChordsSource = DataSource.Analysis;

        await _repository.UpdateAsync(project);
        await _repository.SaveAsync();

        return Ok(new { status = "success" });
    }
}

public record StructureRequest(string artist, string title, double duration, string? projectId = null, string? filePath = null);
public record UpdateStructureRequest(List<SectionDto> sections);
public record SectionDto(string label, double start, double end);

public record UpdateLyricsRequest(List<LyricSegmentDto> lyrics);
public record LyricSegmentDto(double start, double end, string text);

public record UpdateChordsRequest(List<ChordEventDto> chords);
public record ChordEventDto(double time, string chord);
