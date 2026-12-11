//! Image decoding, EXIF orientation, resizing and re-encoding for Node, on the `image` crate.
//!
//! Every function takes the encoded bytes (PNG, JPEG, GIF, WebP or BMP), applies the EXIF orientation, and runs on a
//! blocking thread so decoding and encoding never stall the JS thread. Bytes that are not a decodable image give
//! `None`: the callers omit such an image.

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{
    DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat, ImageReader,
    ImageResult,
};
use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;
use std::io::Cursor;

/// Size and container format of an image, after its EXIF orientation.
#[napi(object)]
pub struct ImageProbe {
    pub width: u32,
    pub height: u32,
    /// `png`, `jpeg`, `gif`, `webp` or `bmp`.
    pub format: String,
}

/// Limits a fitted image must meet; `max_bytes` bounds the base64 text of the encoded image.
#[napi(object)]
pub struct ImageFitLimits {
    pub max_width: u32,
    pub max_height: u32,
    pub max_bytes: f64,
    pub jpeg_quality: u32,
}

/// An image within the limits, with the size it had before.
#[napi(object)]
pub struct FittedImage {
    /// Encoded bytes of the resized image; absent when the input already met every limit and is kept as it is.
    pub data: Option<Uint8Array>,
    /// `image/png` or `image/jpeg` when `data` is present.
    pub mime_type: Option<String>,
    pub original_width: u32,
    pub original_height: u32,
    pub width: u32,
    pub height: u32,
}

struct Decoded {
    image: DynamicImage,
    format: ImageFormat,
}

fn format_name(format: ImageFormat) -> Option<&'static str> {
    match format {
        ImageFormat::Png => Some("png"),
        ImageFormat::Jpeg => Some("jpeg"),
        ImageFormat::Gif => Some("gif"),
        ImageFormat::WebP => Some("webp"),
        ImageFormat::Bmp => Some("bmp"),
        _ => None,
    }
}

fn decode(bytes: &[u8]) -> Option<Decoded> {
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let format = reader.format()?;
    format_name(format)?;
    let mut decoder = reader.into_decoder().ok()?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    Some(Decoded { image, format })
}

fn encode_png(image: &DynamicImage) -> ImageResult<Vec<u8>> {
    let mut out = Vec::new();
    let encoder = PngEncoder::new(&mut out);
    if image.color().has_alpha() {
        let rgba = image.to_rgba8();
        encoder.write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            ExtendedColorType::Rgba8,
        )?;
    } else {
        let rgb = image.to_rgb8();
        encoder.write_image(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            ExtendedColorType::Rgb8,
        )?;
    }
    Ok(out)
}

fn encode_jpeg(image: &DynamicImage, quality: u8) -> ImageResult<Vec<u8>> {
    let rgb = image.to_rgb8();
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, quality).write_image(
        rgb.as_raw(),
        rgb.width(),
        rgb.height(),
        ExtendedColorType::Rgb8,
    )?;
    Ok(out)
}

/// Length of the base64 text of `len` bytes.
fn base64_len(len: usize) -> f64 {
    #[allow(clippy::cast_precision_loss)]
    {
        (len.div_ceil(3) * 4) as f64
    }
}

fn scale_down(value: u32, numerator: u32, denominator: u32) -> u32 {
    let scaled = (f64::from(value) * f64::from(numerator) / f64::from(denominator)).round();
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    {
        (scaled as u32).max(1)
    }
}

/// Three quarters of `value`, at least one less (so the fit loop always ends) and never below 1.
fn shrink(value: u32) -> u32 {
    scale_down(value, 3, 4).min(value.saturating_sub(1)).max(1)
}

/// Smallest first: PNG, then JPEG at each quality; the first that fits `max_bytes` wins.
fn encode_within(
    image: &DynamicImage,
    qualities: &[u8],
    max_bytes: f64,
) -> Option<(Vec<u8>, &'static str)> {
    let png = encode_png(image).ok()?;
    if base64_len(png.len()) < max_bytes {
        return Some((png, "image/png"));
    }
    for quality in qualities {
        let jpeg = encode_jpeg(image, *quality).ok()?;
        if base64_len(jpeg.len()) < max_bytes {
            return Some((jpeg, "image/jpeg"));
        }
    }
    None
}

fn fit(bytes: &[u8], limits: &ImageFitLimits) -> Option<FittedImage> {
    let Decoded { image, .. } = decode(bytes)?;
    let (original_width, original_height) = (image.width(), image.height());
    if original_width <= limits.max_width
        && original_height <= limits.max_height
        && base64_len(bytes.len()) < limits.max_bytes
    {
        return Some(FittedImage {
            data: None,
            mime_type: None,
            original_width,
            original_height,
            width: original_width,
            height: original_height,
        });
    }

    let (mut width, mut height) = (original_width, original_height);
    if width > limits.max_width {
        height = scale_down(height, limits.max_width, width);
        width = limits.max_width.max(1);
    }
    if height > limits.max_height {
        width = scale_down(width, limits.max_height, height);
        height = limits.max_height.max(1);
    }

    let first = u8::try_from(limits.jpeg_quality.clamp(1, 100)).unwrap_or(80);
    let mut qualities = vec![first];
    for step in [85, 70, 55, 40] {
        if !qualities.contains(&step) {
            qualities.push(step);
        }
    }

    loop {
        let resized = image.resize_exact(width, height, FilterType::Lanczos3);
        if let Some((data, mime)) = encode_within(&resized, &qualities, limits.max_bytes) {
            return Some(FittedImage {
                data: Some(data.into()),
                mime_type: Some(mime.to_owned()),
                original_width,
                original_height,
                width,
                height,
            });
        }
        if width == 1 && height == 1 {
            return None;
        }
        width = shrink(width);
        height = shrink(height);
    }
}

fn probe(bytes: &[u8]) -> Option<ImageProbe> {
    let decoded = decode(bytes)?;
    Some(ImageProbe {
        width: decoded.image.width(),
        height: decoded.image.height(),
        format: format_name(decoded.format)?.to_owned(),
    })
}

fn to_png(bytes: &[u8]) -> Option<Vec<u8>> {
    encode_png(&decode(bytes)?.image).ok()
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Option<T> + Send + 'static,
) -> napi::Result<Option<T>> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| napi::Error::from_reason(format!("image task failed: {e}")))
}

/// Width, height (after EXIF orientation) and format of an image; `None` when the bytes are no supported image.
#[napi]
pub async fn image_probe(bytes: Uint8Array) -> napi::Result<Option<ImageProbe>> {
    let bytes = bytes.to_vec();
    blocking(move || probe(&bytes)).await
}

/// `image_probe` on the calling thread, for synchronous callers such as test helpers.
#[napi]
#[must_use]
pub fn image_probe_sync(bytes: Uint8Array) -> Option<ImageProbe> {
    probe(&bytes)
}

/// Orient an image and, when it exceeds the limits (dimensions, or base64 size), shrink it with Lanczos3 and the
/// smallest of PNG or JPEG that fits, then smaller dimensions, down to 1x1. `None` when the bytes are no supported
/// image or nothing fits `max_bytes`.
#[napi]
pub async fn image_fit(
    bytes: Uint8Array,
    limits: ImageFitLimits,
) -> napi::Result<Option<FittedImage>> {
    let bytes = bytes.to_vec();
    blocking(move || fit(&bytes, &limits)).await
}

/// An image re-encoded as PNG with its EXIF orientation applied; `None` when the bytes are no supported image.
#[napi]
pub async fn image_to_png(bytes: Uint8Array) -> napi::Result<Option<Uint8Array>> {
    let bytes = bytes.to_vec();
    blocking(move || to_png(&bytes).map(Uint8Array::from)).await
}

/// `image_to_png` on the calling thread, for the terminal's synchronous image transcoder.
#[napi]
#[must_use]
pub fn image_to_png_sync(bytes: Uint8Array) -> Option<Uint8Array> {
    to_png(&bytes).map(Uint8Array::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage};

    /// A noisy image so that it does not compress away.
    fn noisy(width: u32, height: u32) -> DynamicImage {
        let mut seed = 17_u32;
        DynamicImage::ImageRgb8(RgbImage::from_fn(width, height, |_, _| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let [a, b, c, _] = seed.to_be_bytes();
            Rgb([a, b, c])
        }))
    }

    fn png(image: &DynamicImage) -> Vec<u8> {
        encode_png(image).unwrap_or_default()
    }

    fn dims(bytes: &[u8]) -> Option<(u32, u32)> {
        probe(bytes).map(|p| (p.width, p.height))
    }

    fn limits(max_width: u32, max_height: u32, max_bytes: f64) -> ImageFitLimits {
        ImageFitLimits {
            max_width,
            max_height,
            max_bytes,
            jpeg_quality: 80,
        }
    }

    /// A 2x1 JPEG with an EXIF APP1 segment (after an XMP one) carrying `orientation`.
    fn jpeg_with_orientation(orientation: u8) -> Vec<u8> {
        let base = encode_jpeg(&noisy(2, 1), 90).unwrap_or_default();
        let app1 = |payload: &[u8]| {
            let mut segment = vec![0xff, 0xe1];
            segment.extend_from_slice(&u16::try_from(payload.len() + 2).unwrap_or(0).to_be_bytes());
            segment.extend_from_slice(payload);
            segment
        };
        let xmp = app1(b"http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>");
        let mut exif = b"Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0".to_vec();
        exif.extend_from_slice(&[orientation, 0, 0, 0, 0, 0, 0, 0]);
        let mut out = base[..2].to_vec();
        out.extend(xmp);
        out.extend(app1(&exif));
        out.extend_from_slice(&base[2..]);
        out
    }

    #[test]
    fn probes_each_format() {
        let image = noisy(3, 2);
        let mut bmp = Cursor::new(Vec::new());
        assert!(image.write_to(&mut bmp, ImageFormat::Bmp).is_ok());
        let mut gif = Cursor::new(Vec::new());
        assert!(image.write_to(&mut gif, ImageFormat::Gif).is_ok());
        let cases = [
            (png(&image), "png"),
            (encode_jpeg(&image, 80).unwrap_or_default(), "jpeg"),
            (bmp.into_inner(), "bmp"),
            (gif.into_inner(), "gif"),
        ];
        for (bytes, format) in cases {
            let found = probe(&bytes);
            assert_eq!(
                found.map(|p| (p.width, p.height, p.format)),
                Some((3, 2, format.to_owned()))
            );
        }
    }

    #[test]
    fn rejects_bytes_that_are_no_image() {
        assert!(probe(b"not an image").is_none());
        assert!(to_png(b"").is_none());
        assert!(fit(b"GIF", &limits(10, 10, 1e6)).is_none());
    }

    #[test]
    fn applies_exif_orientation() {
        assert_eq!(dims(&jpeg_with_orientation(1)), Some((2, 1)));
        assert_eq!(dims(&jpeg_with_orientation(6)), Some((1, 2)));
        assert_eq!(dims(&jpeg_with_orientation(8)), Some((1, 2)));
        assert_eq!(dims(&jpeg_with_orientation(3)), Some((2, 1)));
        let converted = to_png(&jpeg_with_orientation(6));
        assert_eq!(converted.as_deref().and_then(dims), Some((1, 2)));
    }

    #[test]
    fn converts_bmp_to_png() {
        let mut bmp = Cursor::new(Vec::new());
        assert!(noisy(4, 4).write_to(&mut bmp, ImageFormat::Bmp).is_ok());
        let converted = to_png(bmp.get_ref()).unwrap_or_default();
        assert_eq!(converted.get(1..4), Some(&b"PNG"[..]));
        assert_eq!(dims(&converted), Some((4, 4)));
    }

    #[test]
    fn keeps_an_image_within_every_limit() {
        let bytes = png(&noisy(8, 8));
        let fitted = fit(&bytes, &limits(100, 100, 1e6));
        assert!(fitted.is_some_and(|f| f.data.is_none() && (f.width, f.height) == (8, 8)));
    }

    #[test]
    fn shrinks_to_the_dimension_limits_keeping_the_aspect_ratio() {
        let bytes = png(&noisy(100, 50));
        let fitted = fit(&bytes, &limits(40, 40, 1e6));
        assert!(
            fitted
                .as_ref()
                .is_some_and(|f| (f.original_width, f.original_height) == (100, 50))
        );
        assert_eq!(fitted.as_ref().map(|f| (f.width, f.height)), Some((40, 20)));
        let data = fitted.and_then(|f| f.data).map(|d| d.to_vec());
        assert_eq!(data.as_deref().and_then(dims), Some((40, 20)));
    }

    #[test]
    fn falls_back_to_jpeg_and_smaller_sizes_for_the_byte_limit() {
        let bytes = png(&noisy(128, 128));
        let budget = base64_len(bytes.len()) * 0.5;
        let fitted = fit(&bytes, &limits(2000, 2000, budget));
        let fitted = fitted.unwrap_or_else(|| FittedImage {
            data: None,
            mime_type: None,
            original_width: 0,
            original_height: 0,
            width: 0,
            height: 0,
        });
        let data = fitted.data.map(|d| d.to_vec()).unwrap_or_default();
        assert!(base64_len(data.len()) < budget);
        assert!(fitted.mime_type.as_deref() == Some("image/jpeg"));
        assert_eq!(dims(&data), Some((fitted.width, fitted.height)));
    }

    #[test]
    fn gives_up_when_even_one_pixel_does_not_fit() {
        let bytes = png(&noisy(16, 16));
        assert!(fit(&bytes, &limits(2000, 2000, 1.0)).is_none());
    }

    #[test]
    fn scales_one_pixel_dimensions_without_reaching_zero() {
        assert_eq!(scale_down(1, 3, 4), 1);
        assert_eq!(scale_down(2000, 1, 4000), 1);
    }

    #[test]
    fn shrinking_always_makes_progress_down_to_one() {
        assert_eq!(shrink(2), 1);
        assert_eq!(shrink(1), 1);
        assert_eq!(shrink(16), 12);
        let mut value = 2000;
        let mut steps = 0;
        while value > 1 {
            value = shrink(value);
            steps += 1;
        }
        assert!(steps < 40);
    }
}
