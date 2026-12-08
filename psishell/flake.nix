{
  description = "psishell: a native GPUI shell for psibase apps (spike)";

  inputs = {
    # Same channels as the psibase flake; flake.lock pins the same revisions so
    # the two dev environments share store paths.
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    flake-utils.url = "github:numtide/flake-utils";
    fenix = {
      url = "github:nix-community/fenix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, flake-utils, fenix }:
    flake-utils.lib.eachSystem [ "x86_64-linux" "aarch64-linux" ] (system:
      let
        pkgs = import nixpkgs { inherit system; };
        lib = pkgs.lib;

        rustToolchain = fenix.packages.${system}.fromToolchainFile {
          file = ./rust-toolchain.toml;
          sha256 = "sha256-gh/xTkxKHL4eiRXzWv8KP7vfjSk61Iq48x47BEDFgfk=";
        };

        rustPlatform = pkgs.makeRustPlatform {
          cargo = rustToolchain;
          rustc = rustToolchain;
        };

        # Linked at build time (found through pkg-config).
        linkedLibs = with pkgs; [
          fontconfig
          freetype
          libxkbcommon
          wayland
          libx11
          libxcb
          openssl
          zlib
        ];

        # Loaded with dlopen at run time by wgpu / the windowing backends, so
        # they have to be on LD_LIBRARY_PATH rather than in the RUNPATH.
        runtimeLibs = with pkgs; [
          vulkan-loader
          libGL
          wayland
          libxkbcommon
          libx11
          libxcb
        ];

        buildTools = with pkgs; [
          pkg-config
          cmake
          perl
        ];

        # On Linux GPUI resolves its default UI font to "IBM Plex Sans". Zed
        # bundles that font; a standalone GPUI app has to bring its own, or view
        # components have no font to lay text out with. Views do not choose
        # fonts: they get this one.
        uiFonts = pkgs.ibm-plex.override { families = [ "sans" ]; };
        uiFontDir = "${uiFonts}/share/fonts/opentype";

        # Rust >= 1.90 links x86_64-linux with its bundled rust-lld when the
        # linker is the default `cc`, which bypasses the Nix ld wrapper and
        # leaves no RUNPATH. Naming the wrapper's gcc keeps the wrapper in the
        # loop (same approach as the psibase flake).
        linker = "${pkgs.stdenv.cc}/bin/gcc";

        psishell = rustPlatform.buildRustPackage {
          pname = "psishell";
          version = "0.1.0";

          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./Cargo.toml
              ./Cargo.lock
              ./crates
              ./scripts
            ];
          };

          cargoLock = {
            lockFile = ./Cargo.lock;
            # GPUI and embedded_gpui are git dependencies pinned by Cargo.lock.
            allowBuiltinFetchGit = true;
          };

          nativeBuildInputs = buildTools ++ [ pkgs.makeWrapper ];
          buildInputs = linkedLibs;
          dontUseCmakeConfigure = true;

          env = {
            CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER = linker;
            CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER = linker;
          };

          # The shell ships no app views: an app's view lives with the app (see
          # scripts/build-view.sh) and is looked up at run time.
          buildPhase = ''
            runHook preBuild
            cargo build --offline --release -p psishell -p psishell_supervisor
            runHook postBuild
          '';

          checkPhase = ''
            runHook preCheck
            cargo test --offline --release -p psishell -p psishell_supervisor
            runHook postCheck
          '';

          installPhase = ''
            runHook preInstall
            install -Dm755 target/release/psishell $out/bin/psishell
            install -Dm755 target/release/plugin-probe $out/bin/psishell-plugin-probe
            install -Dm755 scripts/collect-plugins.sh $out/bin/psishell-collect-plugins
            wrapProgram $out/bin/psishell \
              --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath runtimeLibs} \
              --set-default PSISHELL_FONT_DIR ${uiFontDir}
            wrapProgram $out/bin/psishell-collect-plugins \
              --prefix PATH : ${lib.makeBinPath [ pkgs.unzip pkgs.coreutils ]}
            runHook postInstall
          '';

          meta = {
            description = "A native GPUI shell for psibase apps";
            mainProgram = "psishell";
            platforms = [ "x86_64-linux" "aarch64-linux" ];
          };
        };
      in
      {
        packages.default = psishell;
        packages.psishell = psishell;

        apps.default = {
          type = "app";
          program = "${psishell}/bin/psishell";
        };

        devShells.default = pkgs.mkShell {
          # unzip: scripts/collect-plugins.sh unpacks .psi packages with it.
          nativeBuildInputs = buildTools ++ [ rustToolchain pkgs.unzip ];
          buildInputs = linkedLibs;

          LD_LIBRARY_PATH = lib.makeLibraryPath runtimeLibs;
          PSISHELL_FONT_DIR = uiFontDir;

          shellHook = ''
            # Keep build output out of the flake directory: until psishell is
            # tracked by git the flake is evaluated as `path:`, which copies the
            # whole directory (target/ included) into the store.
            export CARGO_TARGET_DIR="''${CARGO_TARGET_DIR:-''${XDG_CACHE_HOME:-$HOME/.cache}/psishell/target}"

            export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER="${linker}"
            export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER="${linker}"
          '';
        };
      });
}
