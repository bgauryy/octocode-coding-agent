export interface ImageDimensions {
	widthPx: number;
	heightPx: number;
}

/** Fixed-header formats need only the first few decoded bytes. Keep the full decoder for noncanonical input. */
function decodeHeader(base64Data: string, bytes: number): Buffer {
	const prefix = base64Data.slice(0, Math.ceil(bytes / 3) * 4);
	return /[^A-Za-z0-9+/_=-]/.test(prefix) ? Buffer.from(base64Data, "base64") : Buffer.from(prefix, "base64");
}

export function getPngDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = decodeHeader(base64Data, 24);
		if (buffer.length < 24) return null;
		if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) return null;
		return { widthPx: buffer.readUInt32BE(16), heightPx: buffer.readUInt32BE(20) };
	} catch {
		return null;
	}
}

export function getJpegDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");
		if (buffer.length < 2 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;

		let offset = 2;
		while (offset < buffer.length - 9) {
			if (buffer[offset] !== 0xff) {
				offset++;
				continue;
			}
			const marker = buffer[offset + 1];
			if (marker >= 0xc0 && marker <= 0xc2) {
				return { widthPx: buffer.readUInt16BE(offset + 7), heightPx: buffer.readUInt16BE(offset + 5) };
			}
			if (offset + 3 >= buffer.length) return null;
			const length = buffer.readUInt16BE(offset + 2);
			if (length < 2) return null;
			offset += 2 + length;
		}
		return null;
	} catch {
		return null;
	}
}

export function getGifDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = decodeHeader(base64Data, 10);
		if (buffer.length < 10) return null;
		const sig = buffer.subarray(0, 6).toString("ascii");
		if (sig !== "GIF87a" && sig !== "GIF89a") return null;
		return { widthPx: buffer.readUInt16LE(6), heightPx: buffer.readUInt16LE(8) };
	} catch {
		return null;
	}
}

export function getWebpDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = decodeHeader(base64Data, 30);
		if (buffer.length < 30) return null;
		const riff = buffer.subarray(0, 4).toString("ascii");
		const webp = buffer.subarray(8, 12).toString("ascii");
		if (riff !== "RIFF" || webp !== "WEBP") return null;

		const chunk = buffer.subarray(12, 16).toString("ascii");
		if (chunk === "VP8 ") {
			return { widthPx: buffer.readUInt16LE(26) & 0x3fff, heightPx: buffer.readUInt16LE(28) & 0x3fff };
		}
		if (chunk === "VP8L") {
			const bits = buffer.readUInt32LE(21);
			return { widthPx: (bits & 0x3fff) + 1, heightPx: ((bits >> 14) & 0x3fff) + 1 };
		}
		if (chunk === "VP8X") {
			const width = (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1;
			const height = (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1;
			return { widthPx: width, heightPx: height };
		}
		return null;
	} catch {
		return null;
	}
}

export function getImageDimensions(base64Data: string, mimeType: string): ImageDimensions | null {
	if (mimeType === "image/png") return getPngDimensions(base64Data);
	if (mimeType === "image/jpeg") return getJpegDimensions(base64Data);
	if (mimeType === "image/gif") return getGifDimensions(base64Data);
	if (mimeType === "image/webp") return getWebpDimensions(base64Data);
	return null;
}
