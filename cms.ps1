$ErrorActionPreference = 'Stop'
$toolDir = Join-Path $PSScriptRoot '.cms-tools'
$node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
$hasNode = $false
if ($node) { $hasNode = [int]((& $node --version) -replace '^v(\d+).*','$1') -ge 24 }
if (-not $hasNode) {
    # Use a project-local copy of the official Windows distribution.
    $arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    $checksums = @{
        x64 = '7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772'
        arm64 = 'aae1d7736df4a9ba8d29aa4e15690b067f3444d19c1988ffddc9edfa7e9fc348'
    }
    if (-not $checksums.ContainsKey($arch)) { throw "Unsupported Windows architecture: $arch" }
    $archive = "node-v24.23.0-win-$arch"
    $nodeDir = Join-Path $toolDir $archive
    $node = Join-Path $nodeDir 'node.exe'
    if (-not (Test-Path -LiteralPath $node -PathType Leaf)) {
        [IO.Directory]::CreateDirectory($toolDir) | Out-Null
        $scratch = Join-Path $toolDir ([Guid]::NewGuid().ToString())
        [IO.Directory]::CreateDirectory($scratch) | Out-Null
        try {
            $zip = Join-Path $scratch "$archive.zip"
            & curl.exe --fail --silent --show-error --location --retry 2 --output $zip "https://nodejs.org/dist/v24.23.0/$archive.zip"
            if ($LASTEXITCODE -ne 0) { throw 'Could not download the official Node.js archive.' }
            $sha = [Security.Cryptography.SHA256]::Create()
            $stream = [IO.File]::OpenRead($zip)
            try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
            finally { $stream.Dispose(); $sha.Dispose() }
            if ($hash -ne $checksums[$arch]) { throw 'Could not verify the official Node.js archive.' }
            [void][Reflection.Assembly]::Load('System.IO.Compression.FileSystem, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089')
            [IO.Compression.ZipFile]::ExtractToDirectory($zip, $scratch)
            try { [IO.Directory]::Move((Join-Path $scratch $archive), $nodeDir) }
            catch { if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { throw } }
        } finally {
            $absoluteScratch = [IO.Path]::GetFullPath($scratch)
            if ([IO.Path]::GetDirectoryName($absoluteScratch) -eq [IO.Path]::GetFullPath($toolDir)) {
                Remove-Item -LiteralPath $absoluteScratch -Recurse -Force
            }
        }
    }
}
& $node (Join-Path $PSScriptRoot 'cms/cli.mjs') @args
exit $LASTEXITCODE
