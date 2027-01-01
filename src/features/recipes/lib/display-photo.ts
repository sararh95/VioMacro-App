/** Longest side of a stored recipe photo: sharp on a phone card, and about a third of the original file. */
const MAX_SIDE = 1200;
const JPEG_QUALITY = 0.82;

function isSeeThrough(context: CanvasRenderingContext2D, width: number, height: number) {
    const { data } = context.getImageData(0, 0, width, height);
    for (let alpha = 3; alpha < data.length; alpha += 4) if (data[alpha] < 255) return true;
    return false;
}

/**
 * Makes a smaller JPEG copy of a recipe photo for display. Returns the same file when it is already
 * small, has see-through parts, would not get smaller, or cannot be read as a picture.
 * JPEG and not WebP: Safari cannot write WebP from a canvas. Do not use it for AI import originals.
 */
export async function shrinkDisplayPhoto(file: File): Promise<File> {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) return file;
    const source = URL.createObjectURL(file);
    const canvas = document.createElement('canvas');
    try {
        // An <img> applies the camera's rotation note; the copy is saved upright.
        const image = new Image();
        image.src = source;
        await image.decode();
        const scale = MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight);
        const context = canvas.getContext('2d');
        if (!(scale < 1) || !context) return file;
        canvas.width = Math.round(image.naturalWidth * scale);
        canvas.height = Math.round(image.naturalHeight * scale);
        context.imageSmoothingQuality = 'high';
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        if (file.type !== 'image/jpeg' && isSeeThrough(context, canvas.width, canvas.height)) return file;
        const copy = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
        if (!copy || copy.type !== 'image/jpeg' || copy.size >= file.size) return file;
        return new File([copy], `${file.name.replace(/\.[^.]*$/, '')}.jpg`, { type: 'image/jpeg' });
    } catch {
        return file;
    } finally {
        URL.revokeObjectURL(source);
        // iPhones limit the total canvas memory, and an import can hold more than 100 photos.
        canvas.width = canvas.height = 0;
    }
}
