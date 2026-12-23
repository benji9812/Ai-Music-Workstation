using AiMusicWorkstation.Domain.Services;

namespace AiMusicWorkstation.Infrastructure.ExternalServices;

/// Adapter to make SmartImporter compatible with ISmartImporterService

public class SmartImporterAdapter : ISmartImporterService
{
    private readonly SmartImporter _smartImporter;
    
    public SmartImporterAdapter(SmartImporter smartImporter)
    {
        _smartImporter = smartImporter ?? throw new ArgumentNullException(nameof(smartImporter));
    }
    
    public async Task<(string Genre, string? Artist)> GetOfficialMetadataAsync(
        string trackId,
        CancellationToken cancellationToken = default)
    {
        var metadata = await _smartImporter.GetOfficialMetadata(trackId);
        return (metadata.Genre, null);
    }
}
