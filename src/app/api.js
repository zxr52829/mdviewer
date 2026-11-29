/**
 * 后端通信层。
 *
 * 两种运行模式并存：
 *   - exe 模式：Go 宿主提供 /api/*，可读写本地文件、列目录、弹系统文件框
 *   - 纯静态模式：只有静态文件服务，退化为用 fetch 读样例、导出靠下载
 *
 * 前端不写死模式，启动时探测一次 /api/info 决定能力集。
 * 这样同一份前端既能被 Go 宿主托管，也能直接用任意静态服务器打开调试。
 */

const state = {
  mode: 'unknown', // 'exe' | 'static'
  root: '',
  version: '',
  ready: null,
};

/**
 * 会话令牌：由 Go 宿主注入到 index.html 的 <meta name="mdv-token">。
 *
 * 为什么不是 cookie：cookie 会随请求自动发送，"自动携带"正是 CSRF 的成因。
 * 这里由前端显式读 meta 再显式加头，等价于"这个页面证明自己是被本服务加载的"。
 *
 * 静态模式下没有这段 meta，读不到就是空串 —— 此时所有 /api/* 调用本来也
 * 走不到（backendMode 判定会先挡住），不需要额外分支。
 */
const TOKEN_HEADER = 'X-Mdv-Token';

function apiToken() {
  const el = document.querySelector('meta[name="mdv-token"]');
  return el ? el.getAttribute('content') || '' : '';
}

/** 统一给 /api/* 请求补令牌头 */
function authHeaders(extra) {
  const h = Object.assign({}, extra || {});
  const t = apiToken();
  if (t) h[TOKEN_HEADER] = t;
  return h;
}

/**
 * 静态模式下前端侧的读取上限。
 *
 * exe 模式由 Go 宿主在 st.Size() 处拦 32MB，前端不需要重复设限——重复就是两处
 * 阈值要同步改，迟早漂移。静态模式没有服务端，只能在这里判。
 * 取 2MB 而非 32MB：静态模式是调试前端用的，本来也不该喂大文件。
 */
const MAX_STATIC_BYTES = 2 * 1024 * 1024;

/** 探测后端能力，结果缓存。多次调用只发一次请求。 */
export function detectBackend() {
  if (state.ready) return state.ready;

  state.ready = (async () => {
    try {
      const res = await fetch('/api/info', { cache: 'no-store' });
      if (!res.ok) throw new Error('no api');
      const info = await res.json();
      if (info && info.app) {
        state.mode = 'exe';
        state.root = info.root || '';
        state.version = info.version || '';
        return state;
      }
      throw new Error('bad payload');
    } catch {
      state.mode = 'static';
      return state;
    }
  })();

  return state.ready;
}

export function backendMode() {
  return state.mode;
}

export function backendRoot() {
  return state.root;
}

async function getJSON(url) {
  const res = await fetch(url, { cache: 'no-store', headers: authHeaders() });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`返回内容不是 JSON：${text.slice(0, 120)}`);
  }
  if (!res.ok) {
    throw new Error((data && data.error) || `请求失败 ${res.status}`);
  }
  return data;
}

/**
 * 读文件。exe 模式走 /api/read，静态模式退化为 fetch 相对路径。
 * @param {string} path 相对工作根目录的路径
 * @returns {Promise<{content:string, name:string, path:string}>}
 */
export async function readFile(path) {
  await detectBackend();

  if (state.mode === 'exe') {
    const data = await getJSON(`/api/read?path=${encodeURIComponent(path)}`);
    return { content: data.content, name: data.name, path: data.path };
  }

  // 静态模式：路径相对站点根
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`打开失败 ${res.status}：${path}`);

  // 静态模式没有服务端闸门（exe 模式由 Go 侧 32MB 拦截），
  // 这里必须自己判。pieces 表按"百万字符以内"设计，2MB 已远超此前提。
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_STATIC_BYTES) {
    throw new Error(
      `文件 ${(declared / 1048576).toFixed(1)}MB，超过静态模式 2MB 上限（见 docs/KNOWN-LIMITS.md）`
    );
  }
  const content = await res.text();
  if (content.length > MAX_STATIC_BYTES) {
    throw new Error(
      `文件 ${(content.length / 1048576).toFixed(1)}MB，超过静态模式 2MB 上限（见 docs/KNOWN-LIMITS.md）`
    );
  }
  const name = decodeURIComponent(path.substring(path.lastIndexOf('/') + 1));
  return { content, name, path };
}

/**
 * 保存文件。exe 模式原子写回原文件；静态模式只能导出下载。
 * @param {string} path
 * @param {string} content
 * @returns {Promise<{saved:boolean, mode:string, name?:string}>}
 */
export async function saveFile(path, content) {
  await detectBackend();

  if (state.mode === 'exe') {
    const res = await fetch('/api/save', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path, content }),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new Error('保存响应格式异常');
    }
    if (!res.ok) throw new Error((data && data.error) || `保存失败 ${res.status}`);
    return { saved: true, mode: 'exe' };
  }

  // 静态模式：触发浏览器下载
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = path.substring(path.lastIndexOf('/') + 1) || 'untitled.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  return { saved: true, mode: 'static', name: a.download };
}

/**
 * 列目录。仅 exe 模式可用。
 * @param {string} dir 相对路径，'.' 表示根
 */
export async function listDir(dir = '.') {
  await detectBackend();
  if (state.mode !== 'exe') return { dir, entries: [] };
  return getJSON(`/api/list?dir=${encodeURIComponent(dir)}`);
}

/**
 * 弹系统文件选择框。exe 模式可用。
 * 若所选文件在工作区外，服务端会自动把工作区切到该文件所在目录，
 * 返回值里会带上新的 root。
 * @returns {Promise<{path?:string, name?:string, root?:string, cancelled?:boolean}>}
 */
export async function pickFile() {
  await detectBackend();
  if (state.mode !== 'exe') {
    throw new Error('当前为静态模式，不支持系统文件框');
  }
  const res = await getJSON('/api/pick');
  if (res && res.root) state.root = res.root;
  return res;
}

/** 弹系统目录选择框，用于切换工作区 */
export async function pickDirectory() {
  await detectBackend();
  if (state.mode !== 'exe') {
    throw new Error('当前为静态模式，不支持目录选择');
  }
  return getJSON('/api/pickdir');
}

/** 切换工作区根目录 */
export async function setRoot(path) {
  await detectBackend();
  if (state.mode !== 'exe') {
    throw new Error('当前为静态模式，无法切换工作区');
  }
  const res = await fetch('/api/root', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ path }),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error('切换工作区响应格式异常');
  }
  if (!res.ok) throw new Error((data && data.error) || '切换失败');
  state.root = data.root;
  return data;
}

/**
 * 新建文件。拒绝覆盖已存在的文件。
 * @param {string} path 相对工作根目录
 * @param {string} [content]
 */
export async function createFile(path, content = '') {
  await detectBackend();
  if (state.mode !== 'exe') {
    throw new Error('当前为静态模式，无法新建文件');
  }
  const res = await fetch('/api/create', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ path, content }),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error('新建响应格式异常');
  }
  if (!res.ok) throw new Error((data && data.error) || '新建失败');
  return data;
}

/* ---------------- AI 改写 ---------------- */

/**
 * 查询 AI 能力状态。
 *
 * 只回「是否已配置」，key 本身永不跨进程到前端 —— 仓库有公开镜像，
 * 任何进前端代码或响应体的 key 都等于已经泄露。
 *
 * @returns {Promise<{configured:boolean, model:string, source:'env'|'file'|'none'}>}
 */
export async function aiStatus() {
  await detectBackend();
  if (state.mode !== 'exe') {
    return { configured: false, model: '', source: 'none', reason: 'static' };
  }
  try {
    return await getJSON('/api/ai/status');
  } catch {
    return { configured: false, model: '', source: 'none', reason: 'error' };
  }
}

/** 写入 API key。key 只落到本机配置文件，不在前端留存。 */
export async function aiSaveKey(apiKey) {
  await detectBackend();
  if (state.mode !== 'exe') throw new Error('静态模式无法保存 key（需要 exe 后端代理）');
  const res = await fetch('/api/ai/key', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ apiKey }),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error('保存 key 的响应格式异常');
  }
  if (!res.ok) throw new Error((data && data.error) || `保存失败 ${res.status}`);
  return data;
}

/**
 * 执行一次选区改写。
 *
 * @param {{selected:string, instruction:string, language?:string,
 *          contextBefore?:string, contextAfter?:string}} payload
 * @returns {Promise<{text:string, usage?:object, needClarify?:string,
 *          tasks?:string[], missingTasks?:number[]}>}
 */
export async function aiRewrite(payload) {
  await detectBackend();
  if (state.mode !== 'exe') {
    throw new Error('静态模式没有 AI 代理，请用 exe 启动');
  }
  const res = await fetch('/api/ai/rewrite', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // Go 侧的非 JSON 错误走 http.Error，是纯文本
    throw new Error(text.slice(0, 200) || `改写失败 ${res.status}`);
  }
  if (!res.ok) throw new Error((data && data.error) || `改写失败 ${res.status}`);
  // needClarify 是正常响应（200），不是异常 —— 调用方要保留输入状态继续对话，
  // 所以这里原样返回，不抛错。
  return data;
}

/* ---------------- 代码执行 ---------------- */

/**
 * 查询哪些语言能在本机运行、用哪个解释器。
 *
 * 启动时问一次，让不能运行的语言直接禁用按钮并给出原因，
 * 而不是等用户点了才报"找不到 python"。
 *
 * @returns {Promise<{targets:Array<{language:string,label:string,available:boolean,command?:string}>, timeoutMs:number, maxOutput:number}>}
 */
export async function runInfo() {
  await detectBackend();
  if (state.mode !== 'exe') {
    return { targets: [], timeoutMs: 0, maxOutput: 0, reason: 'static' };
  }
  try {
    return await getJSON('/api/run/info');
  } catch {
    return { targets: [], timeoutMs: 0, maxOutput: 0, reason: 'error' };
  }
}

/**
 * 执行一段代码。
 *
 * 与 aiRewrite 的差异：脚本自身的语法错误/异常不是接口失败，
 * 会以 200 返回，错误信息在 stderr 里。只有"语言不支持/解释器找不到"
 * 这类环境问题才抛异常。
 *
 * @param {{language:string, code:string, stdin?:string}} payload
 * @returns {Promise<{stdout:string,stderr:string,exitCode:number,durationMs:number,timedOut:boolean,truncated:boolean,command:string}>}
 */
export async function runCode(payload) {
  await detectBackend();
  if (state.mode !== 'exe') {
    throw new Error('静态模式没有执行后端，请用 exe 启动');
  }
  const res = await fetch('/api/run', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(text.slice(0, 200) || `执行失败 ${res.status}`);
  }
  if (!res.ok) throw new Error((data && data.error) || `执行失败 ${res.status}`);
  return data;
}
