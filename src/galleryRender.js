/**
 * Jutoka Desktop: Clip Gallery video maker (FFmpeg).
 *
 * Makes the same video as the Clip Gallery page on jutoka.com, but with
 * FFmpeg on this computer instead of in the browser:
 *   - the song plays from start to end,
 *   - the picked clips/pictures take turns (or one clip loops),
 *   - lyrics are burned in from timed lines (cues),
 *   - output is a normal H.264/AAC MP4 with its index at the front.
 *
 * Each turn of a clip is made as its own short piece (with its lyrics already
 * on it), and the pieces are then joined without re-encoding, so every frame
 * is encoded once.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const FPS = 24;
const QUALITIES = {
  light: { short: 720, crf: 23 },
  sharp: { short: 1080, crf: 20 },
};

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

function frameSize(format, quality) {
  const q = QUALITIES[quality] || QUALITIES.light;
  const long = even((q.short * 16) / 9);
  return format === 'landscape' ? { W: long, H: q.short } : { W: q.short, H: long };
}

function abortError() {
  const e = new Error('Cancelled');
  e.name = 'AbortError';
  return e;
}

// Run ffmpeg/ffprobe. Resolves with stdout; rejects with the tail of stderr.
function run(bin, args, { cwd, signal, onTime } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const child = spawn(bin, args, { cwd, windowsHide: true });
    let out = '';
    let errTail = '';
    const onAbort = () => { try { child.kill('SIGKILL'); } catch (_) {} };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      errTail = (errTail + s).slice(-4000);
      if (onTime) {
        const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
        if (m) onTime(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
      }
    });
    child.on('error', (e) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) return reject(abortError());
      if (code === 0) resolve(out);
      else reject(new Error(`ffmpeg failed (${code}): ${errTail.split('\n').filter(Boolean).slice(-3).join(' | ')}`));
    });
  });
}

async function probeDuration(ffprobePath, file, cwd) {
  const out = await run(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { cwd });
  const d = parseFloat(String(out).trim());
  return Number.isFinite(d) && d > 0 ? d : 0;
}

// ---------- Lyrics as an .ass subtitle file ----------

function assTime(t) {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

function assText(text) {
  return String(text || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '/')
    .replace(/[{}]/g, '')
    .trim();
}

function buildAss(cues, W, H, style) {
  const portrait = H > W;
  const size = Math.round(portrait ? W * 0.068 : H * 0.062);
  const baseY = Math.round(portrait ? H * 0.72 : H * 0.86);
  const marginLR = Math.round(W * 0.07);
  // Colours are &HAABBGGRR (AA: 00 = solid).
  let primary = '&H00FFFFFF';
  let outlineColour = '&H00000000';
  let back = '&H64000000';
  let borderStyle = 1;
  let outline = Math.max(2, Math.round(size * 0.12));
  let shadow = 2;
  if (style === 'yellow') primary = '&H0000E5FF';
  if (style === 'box') {
    borderStyle = 3; // a box behind the text, drawn in the outline colour
    outlineColour = '&H47000000';
    back = '&H47000000';
    outline = Math.round(size * 0.3);
    shadow = 0;
  }
  const head = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${W}`,
    `PlayResY: ${H}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Lyric,Arial Black,${size},${primary},${primary},${outlineColour},${back},-1,0,0,0,100,100,0,0,${borderStyle},${outline},${shadow},5,${marginLR},${marginLR},0,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const lines = (cues || [])
    .filter((c) => c && c.text && Number(c.end) > Number(c.start))
    .map((c) => {
      const t = assText(style === 'box' ? c.text : String(c.text).toUpperCase());
      return `Dialogue: 0,${assTime(Number(c.start))},${assTime(Number(c.end))},Lyric,,0,0,0,,{\\pos(${Math.round(W / 2)},${baseY})}${t}`;
    });
  return head.concat(lines).join('\n') + '\n';
}

// Copy a heavy system font next to the work files so FFmpeg's caption
// renderer finds one on every computer without any extra setup.
function copyFonts(workDir) {
  const dir = path.join(workDir, 'fonts');
  fs.mkdirSync(dir, { recursive: true });
  const candidates = [
    'C:\\Windows\\Fonts\\ariblk.ttf',
    'C:\\Windows\\Fonts\\arialbd.ttf',
    'C:\\Windows\\Fonts\\arial.ttf',
    '/System/Library/Fonts/Supplemental/Arial Black.ttf',
    '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
    '/Library/Fonts/Arial Black.ttf',
    '/Library/Fonts/Arial Bold.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  ];
  let copied = 0;
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) {
        fs.copyFileSync(f, path.join(dir, path.basename(f)));
        copied += 1;
      }
    } catch (_) { /* skip */ }
  }
  return copied > 0;
}

// ---------- The video ----------

/**
 * @param {object} o
 * @param {string} o.ffmpegPath
 * @param {string} o.ffprobePath
 * @param {string} o.workDir      folder that already holds the song and items
 * @param {string} o.songFile     file name inside workDir
 * @param {Array<{type:'video'|'image', file:string}>} o.items  files inside workDir
 * @param {Array<{start:number,end:number,text:string}>} o.cues
 * @param {string} o.outputPath   where the finished MP4 goes
 */
async function renderGallery(o) {
  const {
    ffmpegPath, ffprobePath, workDir, songFile, cues = [], outputPath,
    format = 'vertical', quality = 'light', style = 'bold', clipMode = 'switch',
    signal, onProgress = () => {},
  } = o;
  const items = (o.items || []).filter((it) => it && it.file && (it.type === 'video' || it.type === 'image'));
  if (!items.length) throw new Error('None of the picked clips could be opened.');
  const use = clipMode === 'loop' ? items.slice(0, 1) : items;
  const { W, H } = frameSize(format, quality);
  const crf = (QUALITIES[quality] || QUALITIES.light).crf;

  onProgress('Reading the song…', 0.02);
  const duration = await probeDuration(ffprobePath, songFile, workDir);
  if (!duration) throw new Error('The song could not be read.');

  // Clip lengths, so each turn of a clip carries on where the last one stopped.
  const clipLen = [];
  for (const it of use) clipLen.push(it.type === 'video' ? await probeDuration(ffprobePath, it.file, workDir).catch(() => 0) : 0);

  const hasLyrics = Array.isArray(cues) && cues.some((c) => c && c.text);
  let lyricsOk = hasLyrics;
  if (hasLyrics) {
    fs.writeFileSync(path.join(workDir, 'lyrics.ass'), buildAss(cues, W, H, style), 'utf8');
    copyFonts(workDir);
  }

  // Plan the turns.
  const n = use.length;
  const segment = clipMode === 'loop' ? Math.max(3, Math.min(8, duration)) : Math.max(3, Math.min(8, duration / Math.max(n, 1)));
  const totalFrames = Math.max(1, Math.ceil(duration * FPS));
  const plan = [];
  if (clipMode === 'loop' && use[0].type === 'video') {
    plan.push({ idx: 0, startFrame: 0, frames: totalFrames });
  } else {
    let f = 0;
    let segNo = 0;
    const segFrames = Math.max(1, Math.round(segment * FPS));
    while (f < totalFrames) {
      const frames = Math.min(segFrames, totalFrames - f);
      plan.push({ idx: clipMode === 'loop' ? 0 : segNo % n, startFrame: f, frames });
      f += frames;
      segNo += 1;
    }
  }

  const used = new Array(n).fill(0);
  const fit = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1`;
  const encode = ['-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-r', String(FPS), '-g', String(FPS * 2), '-video_track_timescale', '12288'];
  const listLines = [];
  let doneFrames = 0;

  for (let p = 0; p < plan.length; p++) {
    if (signal && signal.aborted) throw abortError();
    const seg = plan[p];
    const it = use[seg.idx];
    const outName = `seg_${String(p).padStart(4, '0')}.mp4`;
    const startSec = seg.startFrame / FPS;
    const lyricChain = `setpts=PTS-STARTPTS+${startSec.toFixed(4)}/TB,subtitles=lyrics.ass:fontsdir=fonts,setpts=PTS-STARTPTS`;

    const makeArgs = (withLyrics) => {
      if (it.type === 'video') {
        const len = clipLen[seg.idx];
        const offset = len > 0.5 ? (used[seg.idx] % len) : 0;
        const vf = `${fit},fps=${FPS}${withLyrics ? ',' + lyricChain : ''}`;
        return ['-y', '-hide_banner', '-stream_loop', '-1', '-ss', offset.toFixed(3), '-i', it.file, '-vf', vf, '-frames:v', String(seg.frames), ...encode, outName];
      }
      const N = seg.frames;
      const zoom = `scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase,crop=${W * 2}:${H * 2},zoompan=z='1+0.08*on/${N}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${N}:s=${W}x${H}:fps=${FPS},setsar=1`;
      const vf = `${zoom}${withLyrics ? ',' + lyricChain : ''}`;
      return ['-y', '-hide_banner', '-i', it.file, '-vf', vf, '-frames:v', String(N), ...encode, outName];
    };

    const report = (sec) => {
      const frac = (doneFrames + Math.min(seg.frames, sec * FPS)) / totalFrames;
      onProgress(`Making the video… part ${p + 1} of ${plan.length}`, 0.05 + 0.88 * Math.min(1, frac));
    };
    report(0);
    try {
      await run(ffmpegPath, makeArgs(lyricsOk), { cwd: workDir, signal, onTime: report });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      if (!lyricsOk) throw e;
      // The caption renderer can fail on a computer with no usable font:
      // keep going without lyrics rather than failing the whole video.
      lyricsOk = false;
      await run(ffmpegPath, makeArgs(false), { cwd: workDir, signal, onTime: report });
    }
    used[seg.idx] += seg.frames / FPS;
    doneFrames += seg.frames;
    listLines.push(`file '${outName}'`);
  }

  if (signal && signal.aborted) throw abortError();
  onProgress('Adding the song…', 0.95);
  fs.writeFileSync(path.join(workDir, 'list.txt'), listLines.join('\n') + '\n', 'utf8');
  const joined = 'joined.mp4';
  await run(ffmpegPath, [
    '-y', '-hide_banner', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-i', songFile,
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
    '-t', duration.toFixed(3), '-movflags', '+faststart', joined,
  ], { cwd: workDir, signal });

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.copyFileSync(path.join(workDir, joined), outputPath);
  onProgress('Done', 1);
  return { outputPath, width: W, height: H, duration, lyricsSkipped: hasLyrics && !lyricsOk };
}

module.exports = { renderGallery, frameSize, buildAss };
