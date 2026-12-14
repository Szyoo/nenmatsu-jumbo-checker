// 票面识别核心：与页面 DOM 无关，输入任意画面（video / img / canvas）和取景框，输出组与番号。
// 依赖全局 Tesseract（index.html 从 CDN 加载 tesseract.js v5）。

// 番号固定 6 位、首位是 1（100000～199999）；组是 1～3 位数字，年末ジャンボ最多 200 组
const NUMBER_RE = /^1\d{5}$/;
const GROUP_MAX = 200;
// 送进 OCR 的裁剪图高度（像素）：小字放大到这个高度附近再识别
const TARGET_CROP_HEIGHT = 120;
const MAX_UPSCALE = 4;

let workerPromise = null;

// 常驻一个日文模型 worker（约 2MB，首次加载后浏览器缓存）。识别参数必须用 setParameters 设置：
// Tesseract.recognize 的第三个参数是 worker 配置，放在那里的白名单不会生效。
// 组那一行带「組」字，白名单里留着它，才不会被硬认成数字；番号只认数字
const GROUP_CHARS = "0123456789組";
const NUMBER_CHARS = "0123456789";

function getWorker() {
  if (!workerPromise) {
    const Tesseract = globalThis.Tesseract;
    if (!Tesseract?.createWorker) return Promise.reject(new Error("Tesseract unavailable"));
    workerPromise = (async () => {
      const worker = await Tesseract.createWorker("jpn", 1);
      await worker.setParameters({
        tessedit_pageseg_mode: "7", // 单行文字
        user_defined_dpi: "300",
        preserve_interword_spaces: "0",
      });
      return worker;
    })();
    workerPromise.catch(() => {
      workerPromise = null;
    });
  }
  return workerPromise;
}

/** 打开取景时提前加载模型，按下拍照时就不用再等 */
export function warmUpOcr() {
  getWorker().catch(() => {});
}

function sourceSize(source) {
  if (source instanceof HTMLVideoElement) return { w: source.videoWidth, h: source.videoHeight };
  if (source instanceof HTMLImageElement) return { w: source.naturalWidth, h: source.naturalHeight };
  return { w: source.width, h: source.height };
}

/**
 * 把页面上的取景框换算成原始画面里的矩形。画面元素按 object-fit: cover 显示（居中裁切），
 * 所以要按同样的缩放和偏移反算；四周再放宽一些，免得数字被切掉。
 */
export function frameRectFor(source, box, { padX = 0.08, padY = 0.25 } = {}) {
  const { w: sw, h: sh } = sourceSize(source);
  const sr = source.getBoundingClientRect();
  const br = box.getBoundingClientRect();
  if (!sw || !sh || !sr.width || !sr.height) return null;
  const scale = Math.max(sr.width / sw, sr.height / sh);
  const offX = (sr.width - sw * scale) / 2;
  const offY = (sr.height - sh * scale) / 2;
  let x = (br.left - sr.left - offX) / scale;
  let y = (br.top - sr.top - offY) / scale;
  let w = br.width / scale;
  let h = br.height / scale;
  x -= w * padX;
  w += w * padX * 2;
  y -= h * padY;
  h += h * padY * 2;
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(sw, Math.ceil(x + w));
  const y1 = Math.min(sh, Math.ceil(y + h));
  if (x1 - x0 < 4 || y1 - y0 < 4) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** 截下当前画面（视频会继续走，识别用这一帧） */
export function snapshot(source) {
  const { w, h } = sourceSize(source);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d").drawImage(source, 0, 0, w, h);
  return canvas;
}

// Otsu 自动阈值：按灰度直方图找最能把前景和背景分开的阈值
function otsuThreshold(hist, total) {
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let threshold = 127;
  for (let i = 0; i < 256; i += 1) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      threshold = i;
    }
  }
  return threshold;
}

/**
 * 裁剪 → 放大 → 灰度 → Otsu 二值化，输出白底黑字，四周留白。
 * 不用 ctx.filter（iOS Safari 上不一定生效），全部逐像素算。
 */
export function preprocess(frame, rect) {
  const scale = Math.min(MAX_UPSCALE, Math.max(1, TARGET_CROP_HEIGHT / rect.h));
  const w = Math.round(rect.w * scale);
  const h = Math.round(rect.h * scale);
  const margin = Math.round(h * 0.15);
  const canvas = document.createElement("canvas");
  canvas.width = w + margin * 2;
  canvas.height = h + margin * 2;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(frame, rect.x, rect.y, rect.w, rect.h, margin, margin, w, h);

  const img = ctx.getImageData(margin, margin, w, h);
  const data = img.data;
  const gray = new Uint8ClampedArray(w * h);
  const hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    const v = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    gray[p] = v;
    hist[v] += 1;
  }
  const threshold = otsuThreshold(hist, gray.length);
  let darkCount = 0;
  for (let p = 0; p < gray.length; p += 1) if (gray[p] <= threshold) darkCount += 1;
  // 暗的一侧占多数时说明是深底浅字，翻过来，保证白底黑字
  const invert = darkCount > gray.length / 2;
  for (let p = 0, i = 0; p < gray.length; p += 1, i += 4) {
    const ink = invert ? gray[p] > threshold : gray[p] <= threshold;
    const v = ink ? 0 : 255;
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
    data[i + 3] = 255;
  }
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.putImageData(img, margin, margin);
  return canvas;
}

// 从识别结果里按阅读顺序取出每个字符（文字、置信度）
function symbolsOf(data) {
  const out = [];
  for (const block of data.blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        for (const word of line.words || []) {
          for (const sym of word.symbols || []) {
            const text = String(sym.text || "").trim();
            if (!/^[\d組]$/.test(text)) continue;
            out.push({ text, conf: sym.confidence ?? 0 });
          }
        }
      }
    }
  }
  if (out.length === 0) {
    for (const ch of String(data.text || "").replace(/[^\d組]/g, "")) out.push({ text: ch, conf: data.confidence ?? 0 });
  }
  return out;
}

/**
 * 组：取「組」字前面的数字，合法范围 1～200。没认出「組」时照样取数字（超过 3 位就去掉末尾，
 * 多半是被认成数字的「組」），但一律标为不确定，交给用户核对。
 */
export function parseGroup(symbols) {
  const kumi = symbols.findIndex((s) => s.text === "組");
  const digits = (kumi >= 0 ? symbols.slice(0, kumi) : symbols)
    .filter((s) => s.text !== "組")
    .map((s) => s.text)
    .join("")
    .slice(0, 3);
  const n = Number(digits);
  const inRange = digits.length >= 1 && n >= 1 && n <= GROUP_MAX;
  const value = digits ? String(n).padStart(3, "0") : "";
  return { value, ok: inRange && kumi >= 0, raw: symbols.map((s) => s.text).join("") };
}

/**
 * 番号：找 6 位、首位 1 的一段；多认出几位时取平均置信度最高的那段。
 * 只有恰好认出 6 位且首位是 1 才算确定，其余情况都标为不确定。
 */
export function parseNumber(symbols) {
  symbols = symbols.filter((s) => s.text !== "組");
  const digits = symbols.map((s) => s.text).join("");
  let best = null;
  for (let i = 0; i + 6 <= digits.length; i += 1) {
    const part = digits.slice(i, i + 6);
    const conf = symbols.slice(i, i + 6).reduce((sum, s) => sum + s.conf, 0) / 6;
    const valid = NUMBER_RE.test(part);
    const score = (valid ? 1000 : 0) + conf;
    if (!best || score > best.score) best = { part, valid, score };
  }
  if (!best) return { value: digits, ok: false, raw: digits };
  return { value: best.part, ok: best.valid && digits.length === 6, raw: digits };
}

/**
 * 识别一张票面：frame 是截下的整帧，rects 是 frameRectFor 换算出的组 / 番号区域。
 * 返回 { group, number }，各为 { value, ok, raw, conf }，另带两张预处理图方便排查。
 */
export async function recognizeTicket(frame, rects) {
  const worker = await getWorker();
  const groupImg = preprocess(frame, rects.group);
  const numberImg = preprocess(frame, rects.number);
  await worker.setParameters({ tessedit_char_whitelist: GROUP_CHARS });
  const groupRes = await worker.recognize(groupImg);
  await worker.setParameters({ tessedit_char_whitelist: NUMBER_CHARS });
  const numberRes = await worker.recognize(numberImg);
  const group = parseGroup(symbolsOf(groupRes.data));
  const number = parseNumber(symbolsOf(numberRes.data));
  return {
    group: { ...group, conf: Math.round(groupRes.data.confidence ?? 0) },
    number: { ...number, conf: Math.round(numberRes.data.confidence ?? 0) },
    images: { group: groupImg, number: numberImg },
  };
}
