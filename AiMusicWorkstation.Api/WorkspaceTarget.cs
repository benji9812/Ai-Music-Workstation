using Npgsql;

namespace AiMusicWorkstation.Api;

public static class WorkspaceTarget
{
    private const string Preview = "oogttovmbltsdoysfqun";
    private const string PreviewAuthority = "https://" + Preview + ".supabase.co/auth/v1";

    public static string Authority(string? configured, bool local)
    {
        var value = configured?.TrimEnd('/');
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri)
            || uri.Scheme != Uri.UriSchemeHttps || uri.UserInfo.Length != 0
            || uri.Query.Length != 0 || uri.Fragment.Length != 0
            || uri.AbsolutePath != "/auth/v1" || (local && value != PreviewAuthority))
            throw new InvalidOperationException("Set an explicit Supabase Auth authority for this environment.");
        return value!;
    }

    // Validate the effective Npgsql target after parsing URI or connection-string syntax.
    // Poolers identify the project via the username, not the shared regional hostname.
    public static string Database(string connectionString, string authority)
    {
        if (authority != PreviewAuthority) return connectionString;
        NpgsqlConnectionStringBuilder db;
        try
        {
            db = new NpgsqlConnectionStringBuilder(connectionString);
        }
        catch (Exception ex) when (ex is ArgumentException or FormatException or OverflowException)
        {
            throw new InvalidOperationException("Invalid Preview database configuration.");
        }

        var host = db.Host ?? "";
        if (host is "localhost" or "127.0.0.1" or "::1") return db.ConnectionString;
        var direct = host == $"db.{Preview}.supabase.co";
        var pooler = host.EndsWith(".pooler.supabase.com", StringComparison.Ordinal)
            && host.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-')
            && db.Username?.Split('.') is [string role, Preview] && role.Length > 0;
        if (!direct && !pooler)
            throw new InvalidOperationException("Database target does not match isolated Preview.");

        if (db.SslMode is not (SslMode.Require or SslMode.VerifyCA or SslMode.VerifyFull))
            db.SslMode = SslMode.Require;
        return db.ConnectionString;
    }
}
