use super::*;
#[cfg(windows)]
mod win;
#[cfg(windows)]
pub use win::*;
#[cfg(not(windows))]
pub fn autostart(_: bool) -> Result<()> {
    bail!("Use the user service manager on Linux")
}

#[cfg(windows)]
pub const NOTICES: &str = concat!(
    "Amyuni USB Mobile Monitor Virtual Display 2.0.0.1 (x64)\n",
    include_str!("../native/vendor/amyuni/License.txt"),
    "\n",
    include_str!("../native/nlohmann-LICENSE.txt")
);

#[cfg(not(windows))]
pub const NOTICES: &str = "PC-MCP Linux does not bundle the Windows virtual display driver.";
