const DEFAULT_ALLOWED_EXTENSIONS = [
  '.tif',
  '.tiff',
  '.geotiff',
  '.shp',
  '.shx',
  '.dbf',
  '.prj',
  '.cpg',
  '.qix',
  '.ecw',
  '.jp2',
  '.png',
  '.jpg',
  '.jpeg',
  '.geojson',
  '.json',
  '.gml',
  '.kml',
  '.kmz',
  '.zip',
];

export class UploadConfigurationError extends Error {}

function normalizeExtension(ext: string): string | null {
  const cleaned = ext.trim().toLowerCase();
  if (!cleaned) return null;
  if (cleaned === '.') return null;
  return cleaned.startsWith('.') ? cleaned : `.${cleaned}`;
}

export function getAllowedExtensions(): string[] {
  const raw = process.env.UPLOAD_ALLOWED_EXTENSIONS;
  if (!raw) return DEFAULT_ALLOWED_EXTENSIONS;

  const parsed = raw
    .split(',')
    .map((item) => normalizeExtension(item))
    .filter((item): item is string => Boolean(item));

  if (parsed.length === 0) return DEFAULT_ALLOWED_EXTENSIONS;

  return Array.from(new Set(parsed));
}

export function getMaxFileSizeBytes(): number {
  const rawGb = process.env.UPLOAD_MAX_FILE_SIZE_GB;
  const bytes = Math.floor(Number(rawGb) * 1024 ** 3);
  // The multipart parser uses one additional byte to detect overflow.
  if (!Number.isSafeInteger(bytes + 1) || bytes <= 0) {
    throw new UploadConfigurationError('UPLOAD_MAX_FILE_SIZE_GB must be set to a positive file size in GB.');
  }
  return bytes;
}

export function getUploadConfig() {
  const allowedExtensions = getAllowedExtensions();
  const maxFileSizeBytes = getMaxFileSizeBytes();

  return {
    allowedExtensions,
    maxFileSizeBytes,
    maxFileSizeGb: maxFileSizeBytes / 1024 ** 3,
  };
}
