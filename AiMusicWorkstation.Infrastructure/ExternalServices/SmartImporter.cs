using Microsoft.Extensions.Configuration;
using SpotifyAPI.Web;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AiMusicWorkstation.Infrastructure.ExternalServices
{
    public class OfficialMetadata
    {
        public string Genre { get; set; } = "Uncategorized";
    }

    public class SmartImporter
    {
        private readonly string _spotifyClientId;
        private readonly string _spotifyClientSecret;

        // ✅ Bug 1 fix — en statisk HttpClient med User-Agent satt i konstruktorn
        private static readonly HttpClient _httpClient = new HttpClient();

        public SmartImporter(IConfiguration config)
        {
            _spotifyClientId = config["Spotify:ClientId"];
            _spotifyClientSecret = config["Spotify:ClientSecret"];

            // ✅ Sätt User-Agent en gång — MusicBrainz kräver detta
            if (!_httpClient.DefaultRequestHeaders.Contains("User-Agent"))
                _httpClient.DefaultRequestHeaders.Add(
                    "User-Agent", "AiMusicWorkstation/1.0");
        }

        public static string? ExtractSpotifyId(string? identifier)
        {
            if (string.IsNullOrWhiteSpace(identifier) || identifier.Length > 512) return null;
            if (Regex.IsMatch(identifier, @"\A[A-Za-z0-9]{22}\z")) return identifier;
            var match = Regex.Match(identifier,
                @"\Ahttps://open\.spotify\.com/(?:intl-[a-z]{2}/)?track/([A-Za-z0-9]{22})/?(?:\?[^#\s]*)?\z");
            return match.Success ? match.Groups[1].Value : null;
        }

        public async Task<OfficialMetadata> GetOfficialMetadata(string trackId)
        {
            var id = ExtractSpotifyId(trackId);
            if (id == null || string.IsNullOrEmpty(_spotifyClientId) ||
                string.IsNullOrEmpty(_spotifyClientSecret)) return new OfficialMetadata();
            try
            {
                var spotify = await GetSpotifyClient();
                var track = await spotify.Tracks.Get(id);
                var artist = track.Artists?.FirstOrDefault()?.Name ?? "";
                var title = track.Name ?? "";

                if (!string.IsNullOrEmpty(artist))
                {
                    string genre = await GetGenreFromMusicBrainz(artist, title);
                    return new OfficialMetadata { Genre = genre };
                }
            }
            catch { }
            return new OfficialMetadata();
        }

        // ✅ Bug 2 fix — title-parameter tillagd
        public async Task<string> GetGenreFromMusicBrainz(string artistName, string title = "")
        {
            if (string.IsNullOrWhiteSpace(artistName)) return "Uncategorized";
            try
            {
                // Sök artist
                string query = Uri.EscapeDataString(artistName);
                string searchUrl = $"https://musicbrainz.org/ws/2/artist/?query=artist:{query}&fmt=json&limit=1";
                var searchResp = await _httpClient.GetStringAsync(searchUrl);
                var searchJson = JsonDocument.Parse(searchResp);

                var artists = searchJson.RootElement.GetProperty("artists");
                if (artists.GetArrayLength() == 0) return "Uncategorized";

                string mbid = artists[0].GetProperty("id").GetString() ?? "";
                if (string.IsNullOrEmpty(mbid)) return "Uncategorized";

                // ✅ Bug 3 fix — rate limit: vänta 1.1 sekunder mellan requests
                await Task.Delay(1100);

                // Hämta genres via MBID
                string genreUrl = $"https://musicbrainz.org/ws/2/artist/{mbid}?inc=genres&fmt=json";
                var genreResp = await _httpClient.GetStringAsync(genreUrl);
                var genreJson = JsonDocument.Parse(genreResp);

                var genres = genreJson.RootElement.GetProperty("genres");
                if (genres.GetArrayLength() == 0) return "Uncategorized";

                string best = genres
                    .EnumerateArray()
                    .OrderByDescending(g => g.GetProperty("count").GetInt32())
                    .First()
                    .GetProperty("name")
                    .GetString() ?? "Uncategorized";

                return char.ToUpper(best[0]) + best[1..];
            }
            catch { return "Uncategorized"; }
        }

        private SpotifyClient _spotifyClient;
        private DateTime _tokenExpiry = DateTime.MinValue;

        private async Task<SpotifyClient> GetSpotifyClient()
        {
            if (_spotifyClient != null && DateTime.Now < _tokenExpiry)
                return _spotifyClient;

            var config = SpotifyClientConfig.CreateDefault();
            var request = new ClientCredentialsRequest(_spotifyClientId, _spotifyClientSecret);
            var response = await new OAuthClient(config).RequestToken(request);
            _spotifyClient = new SpotifyClient(config.WithToken(response.AccessToken));
            _tokenExpiry = DateTime.Now.AddSeconds(response.ExpiresIn - 30);
            return _spotifyClient;
        }
    }
}