using AiMusicWorkstation.Api;
using Npgsql;
using Xunit;

namespace AiMusicWorkstation.Tests.Api;

public class WorkspaceTargetTests
{
    private const string Preview = "oogttovmbltsdoysfqun";
    private const string Expected = "https://" + Preview + ".supabase.co/auth/v1";
    private const string Pooler = "Host=aws-1-eu-north-1.pooler.supabase.com;Username=worker.";

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("https://another.supabase.co/auth/v1")]
    [InlineData(Expected + "?project=other")]
    [InlineData(Expected + "/other")]
    public void LocalAuthRequiresIsolatedProject(string? url) =>
        Assert.Throws<InvalidOperationException>(() => WorkspaceTarget.Authority(url, true));

    [Fact]
    public void HostedAuthHasNoDefault() =>
        Assert.Throws<InvalidOperationException>(() => WorkspaceTarget.Authority(null, false));

    [Theory]
    [InlineData("Host=db.other.supabase.co;Username=postgres")]
    [InlineData("Host=db.other.supabase.co;Username=postgres;Host=another")]
    [InlineData("Host=other,aws-1-eu-north-1.pooler.supabase.com;Username=user." + Preview)]
    [InlineData(Pooler + "other")]
    [InlineData(Pooler + "other." + Preview)]
    [InlineData("invalid-setting=private-test-marker")]
    public void RejectsMismatchedTargetsWithoutEchoingInput(string source)
    {
        var ex = Assert.Throws<InvalidOperationException>(() => WorkspaceTarget.Database(source, Expected));
        Assert.DoesNotContain("private-test-marker", ex.ToString());
    }

    [Theory]
    [InlineData("Host=db." + Preview + ".supabase.co;Username=postgres")]
    [InlineData(Pooler + Preview)]
    public void AcceptsOnlyMatchingRemoteTargetWithTls(string source)
    {
        var authority = WorkspaceTarget.Authority(Expected + "/", true);
        var target = WorkspaceTarget.Database(source, authority);
        Assert.Equal(SslMode.Require, new NpgsqlConnectionStringBuilder(target).SslMode);
    }

    [Fact]
    public void AcceptsLoopbackForDisposableDatabase() =>
        Assert.Contains("127.0.0.1", WorkspaceTarget.Database("Host=127.0.0.1", Expected));
}
