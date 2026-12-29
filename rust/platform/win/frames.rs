//! A frame is a short-lived coordinate reference, not a pixel cache. Only
//! the latest usable screenshot per MCP session can authorize one action.
use super::*;

const TTL: Duration = Duration::from_secs(30);
const LIMIT: usize = 128;

struct Stamp {
    id: String,
    client: String,
    epoch: u64,
    at: Instant,
    layout: String,
    window: Option<V>,
    // Physical origin, unscaled extent, and encoded extent for each axis.
    x: (i64, i64, i64),
    y: (i64, i64, i64),
    preferred: bool,
}

#[derive(Default)]
pub(super) struct Book(VecDeque<Stamp>);

pub(super) struct Action {
    pub args: V,
    pub preferred: bool,
    layout: String,
    at: Instant,
}

impl Action {
    pub fn check(&self, layout: &str) -> Result<()> {
        ensure!(
            self.at.elapsed() < TTL,
            "FRAME_STALE: expired; take a new screenshot"
        );
        ensure!(
            self.layout == layout,
            "DESKTOP_CHANGED: frame layout changed; take a new screenshot"
        );
        Ok(())
    }
}

fn point(value: &V, (origin, physical, image): (i64, i64, i64)) -> Result<i64> {
    let pixel = value
        .as_i64()
        .filter(|n| (0..image).contains(n))
        .context("FRAME_BOUNDS: coordinates must be integer pixels inside the returned image")?;
    // Integer arithmetic avoids rounding past the right/bottom edge. Sizes
    // are validated by the capture decoder; origins can be negative.
    let screen = origin + pixel * physical / image;
    ensure!(i32::try_from(screen).is_ok(), "FRAME_BOUNDS");
    Ok(screen)
}

impl Book {
    pub fn clear(&mut self) {
        self.0.clear();
    }
    pub fn forget(&mut self, client: &str) {
        self.0
            .retain(|f| f.client != client && f.at.elapsed() < TTL);
    }
    pub fn issue(&mut self, client: &str, epoch: u64, target: &V, meta: &mut V) -> Result<()> {
        self.forget(client);
        meta["frame_input"] = json!(false);
        if client.is_empty()
            || meta["uniform"] != false
            || meta["backend"] == "repaint"
            || s(&target["layout"]).is_empty()
        {
            return Ok(());
        }
        let n = |k: &str| {
            meta[k]
                .as_i64()
                .filter(|v| i32::try_from(*v).is_ok())
                .context("Invalid frame bounds")
        };
        let x = (n("origin_x")?, n("capture_width")?, n("image_width")?);
        let y = (n("origin_y")?, n("capture_height")?, n("image_height")?);
        ensure!(
            x.1 >= x.2 && x.2 > 0 && y.1 >= y.2 && y.2 > 0,
            "Invalid frame dimensions"
        );
        let window = if meta["route"] == "window" {
            let pid = s(&target["identity"]).parse::<u32>()?;
            let hwnd = target["hwnd"].as_u64().context("Missing target window")?;
            ensure!(pid != 0 && hwnd != 0, "Invalid target window");
            Some(json!({"hwnd":hwnd,"pid":pid,"x":x.0,"y":y.0,"width":x.1,"height":y.1}))
        } else {
            None
        };
        let id = Uuid::new_v4().simple().to_string();
        meta["frame_id"] = json!(id);
        meta["frame_input"] = json!(true);
        meta["frame_ttl_seconds"] = json!(TTL.as_secs());
        self.0.push_front(Stamp {
            id,
            client: client.into(),
            epoch,
            at: Instant::now(),
            layout: layout_key(target, "layout"),
            window,
            x,
            y,
            preferred: target["virtual_preferred"] == true,
        });
        self.0.truncate(LIMIT);
        Ok(())
    }

    pub fn consume(&mut self, client: &str, epoch: u64, args: &V) -> Result<Action> {
        let id = args["frame_id"]
            .as_str()
            .filter(|x| x.len() == 32)
            .context("FRAME_STALE: invalid frame_id")?;
        let index = self
            .0
            .iter()
            .position(|f| f.client == client && f.id == id)
            .context("FRAME_STALE: use the latest screenshot in this MCP session")?;
        let f = self.0.remove(index).unwrap();
        ensure!(
            f.epoch == epoch && f.at.elapsed() < TTL,
            "FRAME_STALE: expired or credentials changed"
        );
        let action = s(&args["action"]);
        let drag = action == "drag";
        ensure!(
            matches!(
                action,
                "move"
                    | "click"
                    | "double_click"
                    | "middle_click"
                    | "right_click"
                    | "scroll"
                    | "drag"
            ),
            "frame_id requires a mouse action"
        );
        ensure!(
            args.as_object().is_some_and(|m| m.keys().all(|k| matches!(
                k.as_str(),
                "action" | "frame_id" | "x" | "y"
            ) || (drag
                && matches!(k.as_str(), "from_x" | "from_y"))
                || (action == "scroll" && k == "delta"))),
            "Unexpected frame action arguments"
        );
        let mut mapped =
            json!({"action":action,"x":point(&args["x"],f.x)?,"y":point(&args["y"],f.y)?});
        if drag {
            mapped["from_x"] = json!(point(&args["from_x"], f.x)?);
            mapped["from_y"] = json!(point(&args["from_y"], f.y)?);
        }
        if let Some(delta) = args.get("delta") {
            mapped["delta"] = delta.clone();
        }
        if let Some(window) = f.window {
            mapped["_frame_window"] = window;
        }
        Ok(Action {
            args: mapped,
            layout: f.layout,
            preferred: f.preferred,
            at: f.at,
        })
    }
}

pub(super) fn encoding(args: &V) -> Result<(&'static str, u8)> {
    match args.get("format").map(V::as_str) {
        None | Some(Some("png")) => {
            ensure!(
                args.get("quality").is_none(),
                "quality is only valid with format=jpeg"
            );
            Ok(("png", 85))
        }
        Some(Some("jpeg")) => {
            let q = match args.get("quality") {
                None => 85,
                Some(v) => v
                    .as_u64()
                    .filter(|n| (1..=100).contains(n))
                    .context("JPEG quality must be an integer from 1 to 100")?
                    as u8,
            };
            Ok(("jpeg", q))
        }
        _ => bail!("format must be png or jpeg"),
    }
}

// Parse the dimensions of the encoder's SOF marker, never search within
// arbitrary APP payloads or compressed data. No image decoder in the broker.
fn jpeg_size(data: &[u8]) -> Option<(u32, u32)> {
    if !data.starts_with(&[0xff, 0xd8]) || !data.ends_with(&[0xff, 0xd9]) {
        return None;
    }
    let mut rest = &data[2..];
    while rest.len() >= 4 && rest[0] == 0xff {
        let mark = rest[1];
        if matches!(mark, 0 | 0xd8..=0xda) {
            return None;
        }
        let len = usize::from(u16::from_be_bytes([rest[2], rest[3]]));
        if len < 2 || len + 2 > rest.len() {
            return None;
        }
        if matches!(mark, 0xc0..=0xc2) {
            if len < 11 || rest[4] != 8 || len != 8 + 3 * usize::from(rest[9]) {
                return None;
            }
            let height = u16::from_be_bytes([rest[5], rest[6]]);
            let width = u16::from_be_bytes([rest[7], rest[8]]);
            return Some((width.into(), height.into()));
        }
        rest = &rest[2 + len..];
    }
    None
}

pub(super) fn valid_image(format: &str, data: &[u8], width: i64, height: i64) -> bool {
    if data.len() < 45
        || data.len() > 64 * 1024 * 1024
        || !(1..=32767).contains(&width)
        || !(1..=32767).contains(&height)
    {
        return false;
    }
    let size = (width as u32, height as u32);
    if format == "jpeg" {
        return jpeg_size(data) == Some(size);
    }
    format == "png"
        && data.starts_with(b"\x89PNG\r\n\x1a\n")
        && &data[12..16] == b"IHDR"
        && &data[data.len() - 8..data.len() - 4] == b"IEND"
        && data[16..20] == size.0.to_be_bytes()
        && data[20..24] == size.1.to_be_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn issue(book: &mut Book, route: &str, backend: &str, flat: bool) -> V {
        let t = json!({"layout":"screen","session_id":2,"remote_session":false,"hwnd":42,"identity":"98"});
        let mut meta = json!({"origin_x":-1920,"origin_y":30,"capture_width":1920,"capture_height":1080,"image_width":960,"image_height":540,"route":route,"backend":backend,"uniform":flat});
        book.issue("A", 3, &t, &mut meta).unwrap();
        json!({"action":"click","frame_id":meta["frame_id"],"x":300,"y":200})
    }
    #[test]
    fn coordinates_bind_client_window_epoch_and_layout() {
        let mut b = Book::default();
        let p = issue(&mut b, "window", "printwindow", false);
        assert!(b.consume("B", 3, &p).is_err());
        let a = b.consume("A", 3, &p).unwrap();
        assert_eq!(a.args["x"], -1320);
        assert_eq!(a.args["y"], 430);
        assert_eq!(a.args["_frame_window"]["pid"], 98);
        assert!(a.check("2:false:screen").is_ok());
        assert!(a.check("2:true:screen").is_err());
        assert!(b.consume("A", 3, &p).is_err());
        let p = issue(&mut b, "desktop", "dxgi", false);
        assert!(b.consume("A", 4, &p).is_err());
        let p = issue(&mut b, "desktop", "dxgi", false);
        b.0.front_mut().unwrap().at -= TTL;
        assert!(b.consume("A", 3, &p).is_err());
    }
    #[test]
    fn dual_monitor_boundary_maps_scaled_drag_without_input() {
        let mut b = Book::default();
        let t = json!({"layout":"left+right","session_id":1,"remote_session":false});
        for (origin, w, iw, src, dst) in [
            (-1920, 3840, 1920, 959, 960),
            (-96, 192, 96, 47, 48),
            (-1920, 3840, 3840, 1919, 1920),
        ] {
            let mut meta = json!({"origin_x":origin,"origin_y":0,"capture_width":w,"capture_height":1080,"image_width":iw,"image_height":540,"route":"desktop","backend":"gdi","uniform":false});
            b.issue("dual", 1, &t, &mut meta).unwrap();
            let action = json!({"action":"drag","from_x":src,"from_y":270,"x":dst,"y":270,"frame_id":meta["frame_id"]});
            let mapped = b.consume("dual", 1, &action).unwrap();
            assert_eq!(mapped.args["from_x"], -(w / iw));
            assert_eq!(mapped.args["x"], 0);
            assert_eq!(mapped.args["y"], 540);
            assert!(mapped.check("1:false:right").is_err());
            assert!(mapped.check("1:false:left+right").is_ok());
        }
        assert_eq!(point(&json!(480), (-1920, 3840, 1920)).unwrap(), -960);
        assert_eq!(point(&json!(1440), (-1920, 3840, 1920)).unwrap(), 960);
        assert!(point(&json!(1920), (-1920, 3840, 1920)).is_err());
    }

    #[test]
    fn bad_images_and_new_observations_retire_frames() {
        let mut b = Book::default();
        let p = issue(&mut b, "desktop", "dxgi", false);
        assert!(issue(&mut b, "rdp", "repaint", false)["frame_id"].is_null());
        assert!(b.consume("A", 3, &p).is_err());
        assert!(issue(&mut b, "window", "wgc", true)["frame_id"].is_null());
        for (key, v) in [
            ("x", json!(960)),
            ("y", json!(-1)),
            ("_frame_window", json!({})),
            ("hwnd", json!(2)),
            ("action", json!("type")),
            ("action", json!("drag")),
        ] {
            let mut p = issue(&mut b, "desktop", "dxgi", false);
            p[key] = v;
            assert!(b.consume("A", 3, &p).is_err());
        }
        let mut p = issue(&mut b, "desktop", "dxgi", false);
        p["action"] = json!("drag");
        p["from_x"] = json!(959);
        p["from_y"] = json!(539);
        let drag = b.consume("A", 3, &p).unwrap();
        assert_eq!(drag.args["from_x"], -2);
        assert_eq!(drag.args["from_y"], 1108);
        assert_eq!(point(&json!(2), (1, 8, 3)).unwrap(), 6);
    }
    #[test]
    fn encoding_contract_and_jpeg_validation() {
        assert_eq!(encoding(&json!({})).unwrap().0, "png");
        assert_eq!(encoding(&json!({"format":"jpeg"})).unwrap().1, 85);
        for p in [
            json!({"quality":80}),
            json!({"format":"jpeg","quality":0}),
            json!({"format":"jpeg","quality":101}),
            json!({"format":"gif"}),
        ] {
            assert!(encoding(&p).is_err());
        }
        let mut jpg = vec![
            0xff, 0xd8, 0xff, 0xe0, 0, 4, 2, 1, 0xff, 0xc0, 0, 11, 8, 0, 48, 0, 96, 1, 1, 1, 0,
        ];
        jpg.resize(50, 0);
        jpg.extend([0xff, 0xd9]);
        assert!(valid_image("jpeg", &jpg, 96, 48));
        assert!(!valid_image("jpeg", &jpg, 95, 48));
        assert!(!valid_image("png", &jpg, 96, 48));
        for i in 0..jpg.len() {
            assert!(!valid_image("jpeg", &jpg[..i], 96, 48));
        }
        jpg[4] = 255;
        assert!(!valid_image("jpeg", &jpg, 96, 48));
    }
}
