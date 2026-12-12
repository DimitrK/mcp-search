import type { Page } from 'playwright';

export const MAX_PIXELS = 1_150_000;
export const MAX_EDGE = 1568;
export const MAX_BASE64 = 1_500_000;

export function fitDimensions(
  width: number,
  height: number,
  maxPixels = MAX_PIXELS,
  maxEdge = MAX_EDGE
): { width: number; height: number } {
  const scale = Math.min(
    1,
    maxEdge / Math.max(width, height),
    Math.sqrt(maxPixels / (width * height))
  );
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

interface ProcessedImage {
  data: string;
  width: number;
  height: number;
  bytes: number;
  luminanceStddev: number;
  downscaled: boolean;
}

async function renderJpeg(
  page: Page,
  source: string,
  width: number,
  height: number,
  quality: number
) {
  return page.evaluate(
    async ({ source, width, height, quality }) => {
      const image = new Image();
      image.src = `data:image/jpeg;base64,${source}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas 2D context unavailable');
      context.drawImage(image, 0, 0, width, height);
      const pixels = context.getImageData(0, 0, width, height).data;
      let sum = 0;
      let squared = 0;
      let count = 0;
      for (let index = 0; index < pixels.length; index += 16) {
        const luminance =
          pixels[index] * 0.2126 + pixels[index + 1] * 0.7152 + pixels[index + 2] * 0.0722;
        sum += luminance;
        squared += luminance * luminance;
        count++;
      }
      const stddev = Math.sqrt(Math.max(0, squared / count - (sum / count) ** 2));
      const encoded = canvas.toDataURL('image/jpeg', quality / 100).split(',')[1];
      return { data: encoded, luminanceStddev: stddev };
    },
    { source, width, height, quality }
  );
}

export async function processScreenshot(
  page: Page,
  original: Buffer,
  width: number,
  height: number,
  quality: number
): Promise<ProcessedImage> {
  const source = original.toString('base64');
  const fit = fitDimensions(width, height);
  let target = fit;
  let encoded = await renderJpeg(page, source, target.width, target.height, quality);
  if (encoded.data.length > MAX_BASE64) {
    encoded = await renderJpeg(page, source, target.width, target.height, Math.min(quality, 65));
  }
  let attempts = 0;
  while (encoded.data.length > MAX_BASE64 && attempts++ < 15) {
    target = fitDimensions(Math.floor(target.width * 0.85), Math.floor(target.height * 0.85));
    encoded = await renderJpeg(page, source, target.width, target.height, Math.min(quality, 65));
  }
  if (encoded.data.length > MAX_BASE64) throw new Error('JPEG payload remains oversized');
  return {
    data: encoded.data,
    width: target.width,
    height: target.height,
    bytes: Buffer.from(encoded.data, 'base64').byteLength,
    luminanceStddev: encoded.luminanceStddev,
    downscaled: target.width < width || target.height < height,
  };
}
