const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { supabaseAdmin } = require('../config/supabase');

let sharp = null;
try {
  sharp = require('sharp');
} catch {
  sharp = null;
}

const SUBMISSIONS_UPLOAD_DIR = path.join(__dirname, '../public/uploads/submissions');
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const ALLOWED_SUBMISSION_EXTS = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain'
};

/**
 * Save an assignment attachment (Word/PDF/TXT or phone photo of handwritten notes).
 * Photos are automatically resized and converted to WebP via sharp to save bandwidth.
 */
async function saveSubmissionAttachment({ fileName, dataUrl, username = 'pastor' } = {}) {
  if (!fileName || !dataUrl) return null;
  const rawName = path.basename(String(fileName).trim());
  const ext = path.extname(rawName).toLowerCase();
  let mime = ALLOWED_SUBMISSION_EXTS[ext];
  if (!mime) {
    return { error: 'Supported uploads: JPG/PNG/WebP photo of handwritten notes, PDF, DOC, DOCX, or TXT.' };
  }

  const match = String(dataUrl).match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    return { error: 'Invalid uploaded file format. Please choose the file again.' };
  }

  let buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0) {
    return { error: 'Uploaded file appears to be empty.' };
  }
  if (buffer.length > 5 * 1024 * 1024) {
    return { error: 'File must be 5 MB or smaller. Try taking a clearer compressed photo or smaller PDF.' };
  }

  let outExt = ext;
  if (IMAGE_EXTS.has(ext) && sharp) {
    try {
      buffer = await sharp(buffer)
        .rotate()
        .resize({ width: 1600, withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer();
      outExt = '.webp';
      mime = 'image/webp';
    } catch {
      // Keep original image buffer if sharp encounters an unreadable image stream
    }
  }

  const safeUser = String(username || 'pastor').replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase() || 'pastor';
  const safeSlug = `${safeUser}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${outExt}`;
  const cleanDisplayName = outExt === '.webp' && IMAGE_EXTS.has(ext)
    ? `${path.basename(rawName, ext)}.webp`
    : rawName;

  // 1. Prefer Supabase Storage bucket (`student-submissions`) on Vercel / production
  if (supabaseAdmin && supabaseAdmin.storage) {
    try {
      let { error } = await supabaseAdmin.storage
        .from('student-submissions')
        .upload(safeSlug, buffer, { contentType: mime, upsert: true });

      if (error && /not found|bucket/i.test(error.message || '')) {
        await supabaseAdmin.storage.createBucket('student-submissions', { public: true }).catch(() => {});
        const retry = await supabaseAdmin.storage
          .from('student-submissions')
          .upload(safeSlug, buffer, { contentType: mime, upsert: true });
        error = retry.error;
      }

      if (!error) {
        const { data: pub } = supabaseAdmin.storage.from('student-submissions').getPublicUrl(safeSlug);
        if (pub && pub.publicUrl) {
          return {
            url: pub.publicUrl,
            name: cleanDisplayName,
            mime,
            sizeBytes: buffer.length
          };
        }
      }
    } catch {
      // Fall through cleanly to local disk fallback
    }
  }

  // 2. Local disk fallback (for local server & offline automated tests)
  try {
    fs.mkdirSync(SUBMISSIONS_UPLOAD_DIR, { recursive: true });
    fs.writeFileSync(path.join(SUBMISSIONS_UPLOAD_DIR, safeSlug), buffer);
    return {
      url: `/uploads/submissions/${safeSlug}`,
      name: cleanDisplayName,
      mime,
      sizeBytes: buffer.length
    };
  } catch {
    // Read-only filesystem fallback (e.g. Vercel without storage configured)
    try {
      const tmpPath = path.join(os.tmpdir(), `pastors-lms-sub-${safeSlug}`);
      fs.writeFileSync(tmpPath, buffer);
    } catch {
      // ignore
    }
    if (mime === 'image/webp' || mime.startsWith('image/')) {
      return {
        url: `data:${mime};base64,${buffer.toString('base64')}`,
        name: cleanDisplayName,
        mime,
        sizeBytes: buffer.length
      };
    }
    return { error: 'Could not save uploaded document without Supabase Storage configured.' };
  }
}

module.exports = {
  ALLOWED_SUBMISSION_EXTS,
  saveSubmissionAttachment
};
