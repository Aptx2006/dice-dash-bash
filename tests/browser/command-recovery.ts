import { createApp, h, ref } from 'vue'
import App from '../../src/App.vue'
import { createRoomApi, ROOM_API } from '../../src/network/client.ts'
import '../../src/style.css'

// 仅本页的可信传输依赖施加故障。房间、HTTP、SSE、界面、权限和规则仍为真实实现。
// 从正常首页创建临时房间，不进入本地练习，不调用模型，不修改全局fetch。
const next = ref<'none' | 'drop-after' | 'drop-before'>('none')
const blockReceipts = ref(false), holdReceipt = ref(false)
const logs = ref<string[]>([])
const panelOpen = ref(true)
let releaseReceipt: (() => void) | undefined
function log(text: string) { logs.value.unshift(`${new Date().toLocaleTimeString()} ${text}`); logs.value = logs.value.slice(0, 10) }
const api = createRoomApi(async (path, init) => {
  const url = String(path)
  if (/\/commands$/.test(url)) {
    const mode = next.value; next.value = 'none'
    const request = JSON.parse(String(init?.body))
    log(`发送 ${request.command.type} · ${request.requestId}`)
    if (mode === 'drop-before') { log('受控：请求未到达服务端'); throw new TypeError('synthetic-before-send') }
    const response = await fetch(path, init)
    if (mode === 'drop-after') { await response.arrayBuffer(); log('受控：服务端已响应，本页丢弃确认'); throw new TypeError('synthetic-after-commit') }
    log(`确认 ${response.status}`); return response
  }
  if (/\/commands\//.test(url)) {
    log('查询本次操作回执')
    if (blockReceipts.value) { log('受控：回执查询断网'); throw new TypeError('synthetic-receipt-offline') }
    if (holdReceipt.value) await new Promise<void>((resolve, reject) => {
      const cleanup = () => { init?.signal?.removeEventListener('abort', abort); releaseReceipt = undefined }
      const abort = () => { cleanup(); reject(new DOMException('已中止', 'AbortError')) }
      releaseReceipt = () => { cleanup(); resolve() }
      if (init?.signal?.aborted) abort(); else init?.signal?.addEventListener('abort', abort, { once: true })
    })
    const response = await fetch(path, init)
    const data = await response.clone().json()
    log(`回执 ${data.status ?? response.status} · revision ${data.snapshot?.revision ?? '?'}`)
    return response
  }
  return fetch(path, init)
})
const toolbar = {
  setup: () => () => h('aside', { style: `position:fixed;left:12px;${panelOpen.value ? 'top:160px' : 'bottom:8px'};z-index:250;width:245px;max-height:55vh;overflow:auto;padding:12px;border:1px solid #b79d70;border-radius:12px;background:#fff7e5;font:12px/1.5 sans-serif;color:#342d23`, 'aria-label': '受控网络故障测试' }, [
    h('strong', '受控网络回归 · 非模型故障'),
    h('button', { onClick: () => { panelOpen.value = !panelOpen.value }, 'aria-expanded': panelOpen.value }, panelOpen.value ? '收起测试工具' : '展开测试工具'),
    h('div', { style: panelOpen.value ? '' : 'display:none' }, [
    h('p', '仅本页模拟丢包；房间与规则仍真实。创建临时联机房间并关闭计时；结束后主动退出。'),
    h('button', { onClick: () => { next.value = 'drop-after'; log('已设置：下一次丢失确认响应') } }, '下一次丢失确认'),
    h('button', { onClick: () => { next.value = 'drop-before'; log('已设置：下一次请求未到达') } }, '下一次请求未到达'),
    h('label', { style: 'display:block' }, [h('input', { type: 'checkbox', checked: blockReceipts.value, onChange: (e: Event) => { blockReceipts.value = (e.target as HTMLInputElement).checked } }), '回执查询断网']),
    h('label', { style: 'display:block' }, [h('input', { type: 'checkbox', checked: holdReceipt.value, onChange: (e: Event) => { holdReceipt.value = (e.target as HTMLInputElement).checked } }), '暂缓回执查询']),
    h('button', { onClick: () => { holdReceipt.value = false; releaseReceipt?.() } }, '释放回执查询'),
    h('p', { role: 'status' }, next.value === 'none' ? '下次正常发送' : next.value === 'drop-after' ? '下次丢失确认响应' : '下次请求未到达'),
    h('ol', { style: 'padding-left:16px;overflow-wrap:anywhere' }, logs.value.map(text => h('li', text))),
    ]),
  ]),
}
const size = new URLSearchParams(location.search).get('size')
if (size === 'portrait' || size === 'landscape') {
  const [width, height] = size === 'portrait' ? [375, 812] : [812, 375]
  createApp({ render: () => [
    h('p', { style: 'margin:0;padding:8px' }, `受控联机回归 · ${width}×${height}内嵌视口 · 非实体设备，故障仅影响本页。`),
    h('iframe', { title: '联机恢复测试视口', src: '/tests/browser/command-recovery.html?frame=1',
      style: `display:block;width:${width}px;height:${height}px;border:1px solid #888;margin:0 auto;max-width:none` }),
  ] }).mount('#app')
} else createApp({ render: () => [h(App), h(toolbar)] }).provide(ROOM_API, api).mount('#app')
