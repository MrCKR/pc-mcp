fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    #[cfg(windows)]
    if std::env::var("CARGO_CFG_TARGET_OS").unwrap() == "windows" {
        let mut build = cc::Build::new();
        build
            .cpp(true)
            .std("c++17")
            .static_crt(true)
            .flag("/EHsc")
            .flag("/utf-8")
            .flag("/permissive-")
            .flag("/Gy")
            .flag("/Gw")
            .flag("/Zc:__cplusplus")
            .define("UNICODE", None)
            .define("_UNICODE", None)
            .define("NOMINMAX", None)
            .include("native/vendor");
        for file in [
            "capture",
            "dxgi",
            "wgc",
            "display",
            "automation",
            "desktop_worker",
            "tray",
            "virtual_check",
        ] {
            let path = format!("native/{file}.cpp");
            println!("cargo:rerun-if-changed={path}");
            build.file(path);
        }
        for path in [
            "native/capture.h",
            "native/capture_route.h",
            "native/persistent_display.h",
            "native/amyuni_monitor.h",
            "native/pipe_output.h",
            "native/profile_form.h",
            "native/vendor/nlohmann/json.hpp",
            "native/pcmcp.rc",
            "build/icon.ico",
        ] {
            println!("cargo:rerun-if-changed={path}");
        }
        assert!(
            std::path::Path::new("native/vendor/nlohmann/json.hpp").exists(),
            "Run scripts/prepare-native.ps1 before compiling Windows"
        );
        build.compile("pcmcp_win32");
        for lib in [
            "user32",
            "gdi32",
            "d3d11",
            "dxgi",
            "windowsapp",
            "dwmapi",
            "wtsapi32",
            "ole32",
            "shell32",
            "advapi32",
            "d2d1",
            "dwrite",
            "uuid",
        ] {
            println!("cargo:rustc-link-lib={lib}");
        }
        embed_resource::compile("native/pcmcp.rc", embed_resource::NONE)
            .manifest_required()
            .unwrap();
    }
}
