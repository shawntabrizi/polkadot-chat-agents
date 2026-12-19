{
  description = "Run AI coding agents as chat bots in the Polkadot app";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      packageJson = builtins.fromJSON (builtins.readFile ./bot-core/package.json);
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          pca = pkgs.buildNpmPackage {
            pname = packageJson.name;
            version = packageJson.version;
            src = ./bot-core;

            npmDepsHash = "sha256-2hMr9fuDJQTpSFGEt5G7q+WXCrpzlamcM5s7aGH7/WQ=";
            dontNpmBuild = true;

            # npm packs the generated vendor descriptors, but not this local file: dependency.
            postInstall = ''
              descriptorPackage="$out/lib/node_modules/${packageJson.name}/node_modules/@polkadot-api/descriptors"
              rm "$descriptorPackage"
              mkdir -p "$descriptorPackage"
              cp -r .papi/descriptors/dist "$descriptorPackage/"
              cp .papi/descriptors/package.json "$descriptorPackage/"
            '';

            meta = {
              description = packageJson.description;
              homepage = packageJson.homepage;
              license = pkgs.lib.licenses.mit;
              mainProgram = "pca";
            };
          };
        in
        {
          inherit pca;
          default = pca;
        }
      );

      apps = forAllSystems (system: {
        default = {
          type = "app";
          program = "${self.packages.${system}.pca}/bin/pca";
        };
      });

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              nodejs_22
              git
              openssh
            ];
          };
        }
      );

      checks = forAllSystems (system: {
        pca = self.packages.${system}.pca;
      });

      formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.nixfmt-rfc-style);
    };
}
