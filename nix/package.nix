# The headless Nimbus gateway and CLI from a published release (Phase 9 slice 7c-2).
#
# The binaries are `bun build --compile` executables with their program appended to the file, so
# they are installed BYTE-FOR-BYTE: no patchelf, no strip, no fixup. That is why NixOS (no FHS
# loader at /lib64) is not supported, and why the Linux build needs the distribution's own
# `bubblewrap` at /usr/bin/bwrap for the connector sandbox. See docs/install.md § Nix.
{
  lib,
  stdenvNoCC,
  fetchurl,
  makeWrapper,
  libsecret,
}:
let
  release = lib.importJSON ./release.json;
  system = stdenvNoCC.hostPlatform.system;
  asset =
    release.assets.${system} or (throw "nimbus: no published build for ${system}");
  isLinux = stdenvNoCC.hostPlatform.isLinux;
  secretToolPath = lib.optionalString isLinux "--prefix PATH : ${lib.makeBinPath [ libsecret ]}";
in
stdenvNoCC.mkDerivation {
  pname = "nimbus";
  inherit (release) version;

  src = fetchurl { inherit (asset) url hash; };
  # The macOS archives are flat; the Linux one holds a bin/ directory.
  sourceRoot = ".";

  nativeBuildInputs = [ makeWrapper ];

  dontConfigure = true;
  dontBuild = true;
  dontPatchELF = true;
  dontStrip = true;
  dontFixup = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out/libexec/nimbus $out/bin
    ${
      if isLinux then
        ''
          for f in nimbus nimbus-gateway nimbus-sandbox-helper vec0.so; do
            cp -p "bin/$f" "$out/libexec/nimbus/$f"
          done
        ''
      else
        ''
          for f in nimbus nimbus-gateway vec0.dylib libsqlite3.dylib; do
            cp -p "$f" "$out/libexec/nimbus/$f"
          done
        ''
    }
    # The gateway resolves vec0, the SQLite library and the sandbox helper beside itself, so the
    # binaries stay together in libexec and bin/ holds wrappers that exec them there. On Linux the
    # Vault runs `secret-tool` (libsecret); both wrappers put nixpkgs' copy on PATH, and the CLI's
    # covers the gateway it spawns from libexec. The user's Secret Service (a keyring) still runs it.
    makeWrapper $out/libexec/nimbus/nimbus $out/bin/nimbus ${secretToolPath}
    makeWrapper $out/libexec/nimbus/nimbus-gateway $out/bin/nimbus-gateway ${secretToolPath}
    runHook postInstall
  '';

  meta = {
    description = "Local-first AI agent framework: the headless Nimbus gateway and CLI";
    homepage = "https://github.com/nimbus-agent/Nimbus";
    license = lib.licenses.agpl3Only;
    mainProgram = "nimbus";
    platforms = [
      "x86_64-linux"
      "aarch64-darwin"
    ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
