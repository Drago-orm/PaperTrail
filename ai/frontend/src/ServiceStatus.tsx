import { useEffect, useState } from 'react'
import { record, request, strings } from './libraryApi'

type Health = {
  status: 'ok'
  model: {
    configured: boolean
    missing: string[]
    errors: string[]
  }
}

type ServiceState =
  | { status: 'loading' }
  | { status: 'ready'; health: Health }
  | { status: 'error'; message: string }

function isHealth(value: unknown): value is Health {
  return (
    record(value) &&
    value.status === 'ok' &&
    record(value.model) &&
    typeof value.model.configured === 'boolean' &&
    strings(value.model.missing) &&
    strings(value.model.errors)
  )
}

export default function ServiceStatus() {
  const [attempt, setAttempt] = useState(0)
  const [service, setService] = useState<ServiceState>({ status: 'loading' })

  useEffect(() => {
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 10_000)
    let active = true

    async function checkHealth() {
      setService({ status: 'loading' })
      try {
        const data = await request('/api/health', { signal: controller.signal })
        if (!isHealth(data)) throw new Error('健康接口返回格式不符合约定')
        if (active) setService({ status: 'ready', health: data })
      } catch (error: unknown) {
        if (active) {
          const message = controller.signal.aborted
            ? '连接超过 10 秒，请确认后端服务已启动。'
            : error instanceof Error
              ? error.message
              : '服务请求失败，未获得有效响应。'
          setService({ status: 'error', message })
        }
      } finally {
        window.clearTimeout(timeout)
      }
    }

    void checkHealth()
    return () => {
      active = false
      controller.abort()
      window.clearTimeout(timeout)
    }
  }, [attempt])

  const model = service.status === 'ready' ? service.health.model : null


  return <details className="service-panel">
    <summary>
      <span className={'service-dot ' + service.status} />
      <span>{service.status === 'ready' ? '本地服务正常' : service.status === 'loading' ? '正在连接' : '服务连接失败'}
        <small>{model ? model.configured ? '模型已配置' : '模型待配置' : '服务状态'}</small>
      </span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
    </summary>
    <div className="service-content" aria-live="polite">
      {service.status === 'error' && <p className="error-message" role="alert">{service.message}</p>}
      {model && <>
        {!!model.missing.length && <p>尚未配置 {model.missing.join('、')}</p>}
        {model.errors.map(message => <p key={message} className="error-message">{message}</p>)}
        <p>{model.configured ? '实际连接情况以任务结果为准。' : '请在后端补全配置，重启后重新检查。'}</p>
      </>}
      <button type="button" disabled={service.status === 'loading'} onClick={() => setAttempt(value => value + 1)}>
        {service.status === 'loading' ? '检查中…' : '重新检查'}
      </button>
    </div>
  </details>
}
