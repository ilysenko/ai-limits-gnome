{
  description = "AI Limits GNOME Shell extension for Codex, Claude, and Antigravity usage";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in {
      packages = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          extension = pkgs.stdenvNoCC.mkDerivation {
            pname = "gnome-shell-extension-ai-limits";
            version = "1.2.3";
            src = self;

            nativeBuildInputs = [ pkgs.glib ];

            dontConfigure = true;
            dontBuild = true;

            installPhase = ''
              runHook preInstall
              ext="$out/share/gnome-shell/extensions/ai-limits@igor.lysenko"
              mkdir -p "$ext"
              cp -r extension/. "$ext/"
              glib-compile-schemas --strict "$ext/schemas"
              runHook postInstall
            '';

            passthru.extensionUuid = "ai-limits@igor.lysenko";

            meta = {
              description = "GNOME Shell extension showing Codex, Claude, and Antigravity usage limits in the top bar";
              homepage = "https://github.com/ilysenko/ai-limits-gnome";
              license = pkgs.lib.licenses.mit;
              platforms = pkgs.lib.platforms.linux;
            };
          };
        in {
          default = extension;
          gnome-shell-extension-ai-limits = extension;
        });
    };
}
