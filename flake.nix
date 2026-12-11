{
  # Phase 9 slice 7c-2: the headless Nimbus gateway and CLI, from the release named in
  # nix/release.json (the release bot updates it after each release).
  #   nix run github:nimbus-agent/Nimbus#nimbus -- --version
  #   nix profile install github:nimbus-agent/Nimbus#nimbus
  # Supported: x86_64-linux with an FHS loader (not NixOS), aarch64-darwin. Not Intel macOS:
  # Nix publishes no installer for it from 2.36 on; Intel Macs use the .pkg or Homebrew.
  description = "Nimbus: local-first AI agent framework (headless gateway + CLI)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-darwin"
      ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAll (pkgs: rec {
        nimbus = pkgs.callPackage ./nix/package.nix { };
        default = nimbus;
      });
      apps = forAll (pkgs: rec {
        nimbus = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.nimbus}/bin/nimbus";
          meta.description = "The Nimbus CLI";
        };
        default = nimbus;
      });
    };
}
