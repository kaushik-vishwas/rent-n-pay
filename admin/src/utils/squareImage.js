/**
 * Center-crop an image File to a square, so category images are uploaded in
 * the 1:1 format the storefront tiles expect. Returns a new File.
 */
export async function cropImageToSquare(file, size = 512) {
  if (!file || !String(file.type || '').startsWith('image/')) return file;

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read image'));
      el.src = url;
    });

    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const sx = (img.naturalWidth - side) / 2;
    const sy = (img.naturalHeight - side) / 2;

    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);

    const outType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, outType, 0.92),
    );
    if (!blob) return file;

    const ext = outType === 'image/png' ? 'png' : 'jpg';
    const base = String(file.name || 'image').replace(/\.[^.]+$/, '');
    return new File([blob], `${base}.${ext}`, { type: outType });
  } finally {
    URL.revokeObjectURL(url);
  }
}
