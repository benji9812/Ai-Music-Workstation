using Microsoft.AspNetCore.Http;
using System.Net.Http.Json;
using AiMusicWorkstation.Shared.Dto;

namespace AiMusicWorkstation.Infrastructure.ExternalServices;

public class PythonEngineClient
{
    public const string CorrelationHeader = "X-Correlation-ID";

    private readonly HttpClient _client;
    private readonly PythonEngineManager _manager;

    public PythonEngineClient(HttpClient client, PythonEngineManager manager)
    {
        _client = client ?? throw new ArgumentNullException(nameof(client));
        _manager = manager ?? throw new ArgumentNullException(nameof(manager));
    }

    public async Task<string> AnalyzeAsync(IFormFile file)
    {
        if (!await _manager.EnsureRunningAsync())
            return "{\"status\":\"error\",\"message\":\"Python engine not reachable\"}";
        using var content = BuildMultipart(file);
        var response = await _client.PostAsync("analyze", content);
        return await response.Content.ReadAsStringAsync();
    }

    public async Task<string> AnalyzeQuickAsync(
        IFormFile file, Guid correlationId, CancellationToken cancellationToken = default,
        bool tempo = true, bool tonality = true, bool harmony = true)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!await _manager.EnsureRunningAsync())
            return "{\"status\":\"error\",\"message\":\"Python engine not reachable\"}";
        cancellationToken.ThrowIfCancellationRequested();

        var content = BuildMultipart(file);
        using var request = new HttpRequestMessage(HttpMethod.Post, "analyze-quick") { Content = content };
        content.Add(new StringContent(tempo ? "true" : "false"), "tempo");
        content.Add(new StringContent(tonality ? "true" : "false"), "tonality");
        content.Add(new StringContent(harmony ? "true" : "false"), "harmony");
        request.Headers.Add(CorrelationHeader, correlationId.ToString("N"));
        using var response = await _client.SendAsync(request, cancellationToken);
        return await response.Content.ReadAsStringAsync(cancellationToken);
    }

    public async Task<string> ReAnalyzeAsync(IFormFile file)
    {
        if (!await _manager.EnsureRunningAsync())
            return "{\"status\":\"error\",\"message\":\"Python engine not reachable\"}";
        using var content = BuildMultipart(file);
        var response = await _client.PostAsync("analyze-only", content);
        return await response.Content.ReadAsStringAsync();
    }

    public async Task<string> GetStructureAsync(object payload)
    {
        if (!await _manager.EnsureRunningAsync())
            return "{\"status\":\"error\",\"message\":\"Python engine not reachable\"}";
        var response = await _client.PostAsJsonAsync("structure", payload);
        return await response.Content.ReadAsStringAsync();
    }

    public async Task<string> StartLyricsJobAsync(string filePath)
    {
        if (!await _manager.EnsureRunningAsync())
            return "{\"status\":\"error\",\"message\":\"Python engine not reachable\"}";
        var response = await _client.PostAsJsonAsync("start-lyrics-job", new { file_path = filePath });
        if (!response.IsSuccessStatusCode)
            return $"{{\"status\":\"error\",\"message\":\"Job not found or engine restarted\",\"code\":{(int)response.StatusCode}}}";
        return await response.Content.ReadAsStringAsync();
    }

    public async Task<string> StartStructureJobAsync(object payload)
    {
        if (!await _manager.EnsureRunningAsync())
            return "{\"status\":\"error\",\"message\":\"Python engine not reachable\"}";
        var response = await _client.PostAsJsonAsync("start-structure-job", payload);
        if (!response.IsSuccessStatusCode)
            return $"{{\"status\":\"error\",\"message\":\"Job not found or engine restarted\",\"code\":{(int)response.StatusCode}}}";
        return await response.Content.ReadAsStringAsync();
    }

    public async Task<string> GetJobStatusAsync(string jobId)
    {
        if (!await _manager.EnsureRunningAsync())
            return "{\"status\":\"error\",\"message\":\"Python engine not reachable\"}";
        var response = await _client.GetAsync($"job-status/{jobId}");
        if (!response.IsSuccessStatusCode)
            return $"{{\"status\":\"error\",\"message\":\"Job not found or engine restarted\",\"code\":{(int)response.StatusCode}}}";
        return await response.Content.ReadAsStringAsync();
    }

    public async Task<string> RescanStemsAsync()
    {
        if (!await _manager.EnsureRunningAsync())
            return "{\"stems\":[]}";
        var response = await _client.GetAsync("rescan-stems");
        return await response.Content.ReadAsStringAsync();
    }

    public Task<bool> IsHealthyAsync() => _manager.IsHealthyAsync();




    public async Task<string> GetAnalysisAsync(string stemsPath)
    {
        if (!await _manager.EnsureRunningAsync())
            return "{\"status\":\"error\",\"message\":\"Python engine not reachable\"}";

        var pathParts = stemsPath.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar });
        if (pathParts.Length < 2)
            return "{\"status\":\"error\",\"message\":\"Invalid stemsPath\"}";

        var folderName = pathParts.Last();
        var model = pathParts.Take(pathParts.Length -1).Last();

        var response = await _client.GetAsync($"analysis-data/{model}/{folderName}");
        return await response.Content.ReadAsStringAsync();
    }

    public async Task<string> SeparateStemsAsync(SeparateStemsRequest request)
    {
        if (!await _manager.EnsureRunningAsync())
            return "{\"status\":\"error\",\"message\":\"Python engine not reachable\"}";

        var response = await _client.PostAsJsonAsync("separate-stems", request);
        return await response.Content.ReadAsStringAsync();
    }


    private static MultipartFormDataContent BuildMultipart(IFormFile file)
    {
        // Disposing the multipart request also closes this stream.
        var content = new MultipartFormDataContent();
        var suffix = Path.GetExtension(file.FileName);
        if (suffix.Length is < 2 or > 8 || !suffix.Skip(1).All(char.IsAsciiLetterOrDigit))
            suffix = ".bin";
        content.Add(new StreamContent(file.OpenReadStream()), "file", "input" + suffix.ToLowerInvariant());
        return content;
    }
}
