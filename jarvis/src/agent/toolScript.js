/**
 * 批量查询脚本的隔离运行环境（Code Mode 试点，2026-12-01 用户同意先在交易员批量选股上试）：
 * 模型写一段 JavaScript，在里面连着调几个只读查询，一次跑完只把结果交回模型，省掉一轮轮来回。
 *
 * 用 QuickJS（编译成 WebAssembly 的独立 JS 引擎，quickjs-emscripten，MIT）运行：
 * 里面没有 process、require、fetch、文件和网络，只能调用这里明确交进去的函数；网页、电脑、手机、服务器同一套。
 * 限制：总时长、查询次数、同时进行的查询数、内存都有上限；超时或停止就中断脚本。
 */

const DEFAULTS = { timeoutMs: 60_000, maxCalls: 60, concurrency: 4, memoryBytes: 32 * 1024 * 1024, maxResultChars: 60_000 };

let quickjs = null;
/** 用到时才加载（约 0.5MB 的 WebAssembly），不进首屏主包 */
async function loadQuickJS() {
  if (!quickjs) {
    quickjs = (async () => {
      const [{ newQuickJSWASMModuleFromVariant }, variant] = await Promise.all([
        import('quickjs-emscripten-core'),
        import('@jitl/quickjs-wasmfile-release-sync').then((m) => m.default)
      ]);
      return newQuickJSWASMModuleFromVariant(variant);
    })().catch((error) => {
      quickjs = null;
      throw error;
    });
  }
  return quickjs;
}

const scriptError = (message, code = 'TOOL_SCRIPT') => Object.assign(new Error(message), { code, kind: 'validation' });

/** 一个简单的排队器：同时最多 n 个查询，免得一次几十个请求把行情接口打挂 */
function limiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { task, resolve, reject } = queue.shift();
    task()
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };
  return (task) =>
    new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject });
      next();
    });
}

/**
 * 运行脚本。
 * @param {string} code  async 函数体，用 `await api.名字(参数)` 调查询，用 return 交回结果
 * @param {{ functions: Record<string, (args: any) => Promise<any>>, signal?: AbortSignal, onCall?: (info: object) => void }} options
 * @returns {Promise<{ result: any, calls: Array<{ name: string, ok: boolean, ms: number }>, logs: string[], ms: number }>}
 */
export async function runToolScript(code, { functions, signal, onCall, ...limits } = {}) {
  const { timeoutMs, maxCalls, concurrency, memoryBytes, maxResultChars } = { ...DEFAULTS, ...limits };
  const source = String(code ?? '');
  if (!source.trim()) throw scriptError('脚本是空的');
  if (source.length > 20_000) throw scriptError('脚本超过 2 万字，请写得精简些');
  const names = Object.keys(functions || {});
  if (!names.length) throw scriptError('没有可用的查询');
  signal?.throwIfAborted();

  const QuickJS = await loadQuickJS();
  const started = Date.now();
  const deadline = started + timeoutMs;
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(memoryBytes);
  runtime.setMaxStackSize(1024 * 1024);
  runtime.setInterruptHandler(() => Date.now() > deadline || Boolean(signal?.aborted));
  const vm = runtime.newContext();
  const calls = [];
  const logs = [];
  const deferreds = new Set();
  const queue = limiter(concurrency);
  let disposed = false;

  const pump = () => {
    if (disposed) return;
    const done = runtime.executePendingJobs();
    if (done.error) done.error.dispose();
  };

  try {
    // 宿主函数：__call(名字, JSON参数) → Promise<JSON结果字符串>
    const call = vm.newFunction('__call', (nameHandle, argsHandle) => {
      const name = vm.getString(nameHandle);
      const raw = argsHandle ? vm.getString(argsHandle) : '{}';
      const deferred = vm.newPromise();
      deferreds.add(deferred);
      const settle = (ok, text) => {
        if (disposed) return;
        const value = ok ? vm.newString(text) : vm.newError(text);
        (ok ? deferred.resolve : deferred.reject)(value);
        value.dispose();
        deferreds.delete(deferred);
        deferred.dispose();
        pump();
      };
      if (!names.includes(name)) {
        queueMicrotask(() => settle(false, `没有这个查询：${name}；可用的有 ${names.join('、')}`));
        return deferred.handle;
      }
      if (calls.length >= maxCalls) {
        queueMicrotask(() => settle(false, `查询次数超过上限 ${maxCalls} 次，请缩小范围`));
        return deferred.handle;
      }
      let args;
      try {
        args = JSON.parse(raw || '{}');
      } catch {
        queueMicrotask(() => settle(false, '参数必须是能转成 JSON 的对象'));
        return deferred.handle;
      }
      const record = { name, ok: false, ms: 0 };
      calls.push(record);
      const t = Date.now();
      queue(() => Promise.resolve().then(() => functions[name](args)))
        .then(
          (value) => {
            record.ok = true;
            return typeof value === 'string' ? value : JSON.stringify(value ?? null);
          },
          (error) => {
            throw error;
          }
        )
        .then(
          (text) => {
            record.ms = Date.now() - t;
            onCall?.({ ...record, total: calls.length });
            settle(true, text);
          },
          (error) => {
            record.ms = Date.now() - t;
            onCall?.({ ...record, total: calls.length, error: String(error?.message || error) });
            settle(false, String(error?.message || error).slice(0, 500));
          }
        );
      return deferred.handle;
    });
    vm.setProp(vm.global, '__call', call);
    call.dispose();

    const log = vm.newFunction('__log', (textHandle) => {
      if (logs.length < 100) logs.push(vm.getString(textHandle).slice(0, 2000));
    });
    vm.setProp(vm.global, '__log', log);
    log.dispose();

    // 每个查询包成 api.名字(参数)：返回的 JSON 自动解析成对象，解析不了就原样给字符串
    const prelude = `const api = Object.freeze({${names
      .map((name) => `${JSON.stringify(name)}: (args = {}) => __call(${JSON.stringify(name)}, JSON.stringify(args)).then((t) => { try { return JSON.parse(t); } catch { return t; } })`)
      .join(',')}});
const console = { log: (...a) => __log(a.map((v) => typeof v === 'string' ? v : JSON.stringify(v)).join(' ')) };
globalThis.__result = (async () => {\n${source}\n})().then((v) => JSON.stringify(v === undefined ? null : v));`;
    const evaluated = vm.evalCode(prelude, 'script.js');
    if (evaluated.error) {
      const detail = vm.dump(evaluated.error);
      evaluated.error.dispose();
      throw scriptError(`脚本有语法错误：${detail?.message || detail}`);
    }
    evaluated.value.dispose();

    const promiseHandle = vm.getProp(vm.global, '__result');
    const native = vm.resolvePromise(promiseHandle);
    promiseHandle.dispose();
    pump();
    // 等脚本结束；超时、停止也要能及时退出（宿主查询还在路上时 QuickJS 的中断管不到）
    let timer;
    const stop = new Promise((_, reject) => {
      const check = () => {
        if (signal?.aborted) reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        else if (Date.now() > deadline) reject(scriptError(`脚本运行超过 ${Math.round(timeoutMs / 1000)} 秒，已停止`, 'TOOL_SCRIPT_TIMEOUT'));
        else timer = setTimeout(check, 200);
      };
      check();
    });
    let outcome;
    try {
      outcome = await Promise.race([native, stop]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome.error) {
      const detail = vm.dump(outcome.error);
      outcome.error.dispose();
      const message = String(detail?.message || detail);
      throw scriptError(/interrupted/.test(message) ? `脚本运行超过 ${Math.round(timeoutMs / 1000)} 秒，已停止` : `脚本出错：${message}`.slice(0, 800));
    }
    const text = vm.getString(outcome.value);
    outcome.value.dispose();
    if (text.length > maxResultChars) throw scriptError(`脚本返回的内容太长（${text.length} 字），请只返回筛选后的结果`);
    return { result: JSON.parse(text), calls, logs, ms: Date.now() - started };
  } finally {
    disposed = true;
    for (const deferred of deferreds) {
      try {
        deferred.dispose();
      } catch {
        // 已释放
      }
    }
    try {
      vm.dispose();
      runtime.dispose();
    } catch {
      // 脚本被强行中断时 QuickJS 里可能还挂着对象，释放失败不影响结果；这个运行环境之后不再用
      quickjs = null;
    }
  }
}
