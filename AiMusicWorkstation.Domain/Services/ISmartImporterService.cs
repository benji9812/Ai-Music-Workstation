namespace AiMusicWorkstation.Domain.Services;

public interface ISmartImporterService
{
    Task<(string Genre, string? Artist)> GetOfficialMetadataAsync(
        string trackId,
        CancellationToken cancellationToken = default);
}
