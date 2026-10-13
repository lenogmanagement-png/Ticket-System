import multer from 'multer';
import { extname } from 'node:path';

export const MAX_ATTACHMENT_SIZE = 5 * 1024 * 1024;
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.pdf': 'application/pdf' };
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ATTACHMENT_SIZE + 1, files: 1, fields: 5, fieldSize: 64 * 1024, parts: 6 },
  fileFilter(req, file, cb) {
    if (req.user.role !== 'user') {
      return cb(Object.assign(new Error('Only User accounts may attach files when submitting a ticket.'), { status: 403 }));
    }
    const expected = TYPES[extname(file.originalname).toLowerCase()];
    if (!expected || (file.mimetype !== expected && file.mimetype !== 'application/octet-stream')) {
      return cb(new Error('Unsupported attachment format. Choose a JPEG, PNG, or PDF file.'));
    }
    file.mimetype = expected; // Never persist a caller's arbitrary MIME type.
    cb(null, true);
  },
}).single('attachment');

export function parseTicketUpload(req, res, next) {
  upload(req, res, (err) => {
    if (err) {
      const tooLarge = err.code === 'LIMIT_FILE_SIZE';
      const error = tooLarge ? 'The attachment must be 5 MB or smaller.'
        : err instanceof multer.MulterError ? 'Attach only one JPEG, PNG, or PDF file, maximum 5 MB.'
        : err.message;
      return res.status(tooLarge ? 413 : err.status || 400).json({ error });
    }
    if (req.file) {
      if (req.file.size > MAX_ATTACHMENT_SIZE) {
        return res.status(413).json({ error: 'The attachment must be 5 MB or smaller.' });
      }
      const data = req.file.buffer;
      const isPng = data.length >= 33
        && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        && data.subarray(12, 16).toString('ascii') === 'IHDR'
        && data.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'));
      const isJpeg = data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
        && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9;
      const isPdf = data.length >= 16 && /^%PDF-(?:1\.[0-7]|2\.0)(?:\r|\n)/.test(data.subarray(0, 16).toString('ascii'))
        && /%%EOF\s*$/.test(data.subarray(-1024).toString('ascii'));
      const valid = { 'image/png': isPng, 'image/jpeg': isJpeg, 'application/pdf': isPdf }[req.file.mimetype];
      if (!valid) return res.status(400).json({ error: 'The attachment contents do not match a supported JPEG, PNG, or PDF file.' });
    }
    next();
  });
}
