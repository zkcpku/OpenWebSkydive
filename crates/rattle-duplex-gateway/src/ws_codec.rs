//! Pure-Rust RFC 6455 WebSocket Upgrade, Client Handshake, and Frame Codec (`ws_codec.rs`).
//!
//! Zero external dependencies beyond `std`: supports large 64-bit frames (616px base64 JPEGs),
//! client-to-server masking, server-to-client unmasked frames, Ping/Pong, and HTTP control routes.

use std::io::{self, Read, Write};
use std::net::TcpStream;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsFrame {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close,
}

#[derive(Debug)]
pub struct IncomingHttpRequest {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl IncomingHttpRequest {
    pub fn header(&self, key: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v.as_str())
    }

    pub fn is_websocket_upgrade(&self) -> bool {
        self.header("upgrade")
            .map(|v| v.to_ascii_lowercase().contains("websocket"))
            .unwrap_or(false)
    }
}

pub fn read_http_request(stream: &mut TcpStream) -> io::Result<IncomingHttpRequest> {
    let mut buf = Vec::with_capacity(2048);
    let mut byte = [0u8; 1];
    while !buf.ends_with(b"\r\n\r\n") {
        let n = stream.read(&mut byte)?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "EOF reading HTTP header"));
        }
        buf.push(byte[0]);
        if buf.len() > 65536 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "HTTP header too large"));
        }
    }
    let header_str = String::from_utf8_lossy(&buf[..buf.len() - 4]);
    let mut lines = header_str.split("\r\n");
    let req_line = lines.next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_string();
    let path = parts.next().unwrap_or("/").to_string();

    let mut headers = Vec::new();
    let mut content_len = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let kt = k.trim().to_string();
            let vt = v.trim().to_string();
            if kt.eq_ignore_ascii_case("content-length") {
                content_len = vt.parse().unwrap_or(0);
            }
            headers.push((kt, vt));
        }
    }

    let mut body = vec![0u8; content_len];
    if content_len > 0 {
        stream.read_exact(&mut body)?;
    }

    Ok(IncomingHttpRequest {
        method,
        path,
        headers,
        body,
    })
}

pub fn accept_websocket_upgrade(
    stream: &mut TcpStream,
    req: &IncomingHttpRequest,
) -> io::Result<()> {
    let key = req.header("sec-websocket-key").ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "Missing Sec-WebSocket-Key")
    })?;
    let accept_val = compute_ws_accept_key(key);
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Accept: {accept_val}\r\n\r\n"
    );
    stream.write_all(response.as_bytes())?;
    stream.flush()
}

pub fn connect_websocket_client(url: &str) -> io::Result<TcpStream> {
    let stripped = url
        .strip_prefix("ws://")
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Only ws:// supported"))?;
    let (host_port, path) = match stripped.find('/') {
        Some(idx) => (&stripped[..idx], &stripped[idx..]),
        None => (stripped, "/"),
    };
    let addr = if host_port.contains(':') {
        host_port.to_string()
    } else {
        format!("{host_port}:80")
    };
    let mut stream = TcpStream::connect(&addr)?;
    stream.set_nodelay(true)?;
    let handshake = format!(
        "GET {path} HTTP/1.1\r\n\
         Host: {host_port}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n"
    );
    stream.write_all(handshake.as_bytes())?;
    stream.flush()?;

    let resp = read_http_request(&mut stream)?;
    if !resp.method.contains("101") && !resp.path.contains("101") {
        return Err(io::Error::new(
            io::ErrorKind::ConnectionRefused,
            format!("Upstream WS rejected handshake: {} {}", resp.method, resp.path),
        ));
    }
    Ok(stream)
}

pub fn read_ws_frame(stream: &mut TcpStream) -> io::Result<WsFrame> {
    let mut message_buf = Vec::new();
    let mut msg_opcode = 0u8;

    loop {
        let mut hdr = [0u8; 2];
        stream.read_exact(&mut hdr)?;
        let fin = (hdr[0] & 0x80) != 0;
        let opcode = hdr[0] & 0x0F;
        let masked = (hdr[1] & 0x80) != 0;
        let len_code = (hdr[1] & 0x7F) as usize;

        let payload_len = if len_code == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext)?;
            u16::from_be_bytes(ext) as usize
        } else if len_code == 127 {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext)?;
            u64::from_be_bytes(ext) as usize
        } else {
            len_code
        };

        let mut mask_key = [0u8; 4];
        if masked {
            stream.read_exact(&mut mask_key)?;
        }

        let mut payload = vec![0u8; payload_len];
        if payload_len > 0 {
            stream.read_exact(&mut payload)?;
        }
        if masked {
            for (i, b) in payload.iter_mut().enumerate() {
                *b ^= mask_key[i & 3];
            }
        }

        match opcode {
            0x8 => return Ok(WsFrame::Close),
            0x9 => return Ok(WsFrame::Ping(payload)),
            0xA => return Ok(WsFrame::Pong(payload)),
            0x1 | 0x2 => {
                msg_opcode = opcode;
                message_buf.extend_from_slice(&payload);
                if fin {
                    break;
                }
            }
            0x0 => {
                message_buf.extend_from_slice(&payload);
                if fin {
                    break;
                }
            }
            _ => {
                if fin {
                    break;
                }
            }
        }
    }

    if msg_opcode == 0x2 {
        Ok(WsFrame::Binary(message_buf))
    } else {
        let s = String::from_utf8(message_buf)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        Ok(WsFrame::Text(s))
    }
}

pub fn write_ws_frame(stream: &mut TcpStream, frame: &WsFrame, mask_client: bool) -> io::Result<()> {
    let (opcode, payload): (u8, &[u8]) = match frame {
        WsFrame::Text(s) => (0x1, s.as_bytes()),
        WsFrame::Binary(b) => (0x2, b.as_slice()),
        WsFrame::Close => (0x8, &[]),
        WsFrame::Ping(b) => (0x9, b.as_slice()),
        WsFrame::Pong(b) => (0xA, b.as_slice()),
    };

    let mut out = Vec::with_capacity(payload.len() + 14);
    out.push(0x80 | opcode);
    let mask_bit = if mask_client { 0x80 } else { 0x00 };
    let len = payload.len();
    if len < 126 {
        out.push(mask_bit | (len as u8));
    } else if len <= 65535 {
        out.push(mask_bit | 126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(mask_bit | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }

    if mask_client {
        let mask = [0x37u8, 0xfa, 0x21, 0x3d];
        out.extend_from_slice(&mask);
        for (i, &b) in payload.iter().enumerate() {
            out.push(b ^ mask[i & 3]);
        }
    } else {
        out.extend_from_slice(payload);
    }

    stream.write_all(&out)?;
    stream.flush()
}

pub fn write_http_json(stream: &mut TcpStream, status: u16, json_body: &str) -> io::Result<()> {
    let reason = if status == 200 { "OK" } else { "Bad Request" };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n\
         {json_body}",
        json_body.len()
    );
    stream.write_all(resp.as_bytes())?;
    stream.flush()
}

pub fn compute_ws_accept_key(client_key: &str) -> String {
    let mut input = String::with_capacity(client_key.trim().len() + WS_GUID.len());
    input.push_str(client_key.trim());
    input.push_str(WS_GUID);
    let digest = sha1_digest(input.as_bytes());
    base64_encode(&digest)
}

/// Compact RFC 3174 SHA-1 used exclusively for RFC 6455 `Sec-WebSocket-Accept`.
fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0x00);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc6455_accept_vector_matches_spec() {
        assert_eq!(
            compute_ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }
}
