import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Pause, Play, RefreshCw } from 'lucide-react'
import { api } from '../api'
import type { Instance, InstanceLossResponse } from '../types'
import { Button, CopyButton, ErrorLine, Modal } from './ui'

interface SeriesPoint {
  x: number
  train: number | null
  val: number | null
}

function fmtLoss(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  if (v === 0) return '0'
  const abs = Math.abs(v)
  if (abs >= 100) return v.toFixed(2)
  if (abs >= 1) return v.toFixed(4)
  if (abs >= 0.001) return v.toFixed(5)
  return v.toExponential(2)
}

function applyEma(values: Array<number | null>, alpha: number): Array<number | null> {
  if (alpha <= 0) return values
  let prev: number | null = null
  return values.map((v) => {
    if (v === null) return null
    prev = prev === null ? v : prev * alpha + v * (1 - alpha)
    return prev
  })
}

export function LossChartModal({
  instance,
  onClose,
}: {
  instance: Instance
  onClose: () => void
}) {
  const [data, setData] = useState<InstanceLossResponse | null>(null)
  const [selectedSource, setSelectedSource] = useState('')
  const [selectedSub, setSelectedSub] = useState<string>('total')
  const [showTrain, setShowTrain] = useState(true)
  const [showVal, setShowVal] = useState(true)
  const [logScale, setLogScale] = useState(false)
  const [smooth, setSmooth] = useState(false)
  const [live, setLive] = useState(true)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)

  const fetchLoss = useCallback(
    async (sourceOverride?: string, showSpinner = false) => {
      if (showSpinner) setLoading(true)
      try {
        const res = await api.instanceLoss(
          instance.id,
          sourceOverride !== undefined ? sourceOverride : selectedSource,
          true,
        )
        setData(res)
        setError('')
        if (!selectedSource && res.active_source) {
          setSelectedSource(res.active_source)
        }
        if (selectedSub !== 'total' && !res.sub_series.includes(selectedSub)) {
          setSelectedSub('total')
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : '读取失败')
      } finally {
        setLoading(false)
      }
    },
    [instance.id, selectedSource, selectedSub],
  )

  useEffect(() => {
    void fetchLoss(selectedSource, true)
  }, [fetchLoss, selectedSource])

  useEffect(() => {
    if (!live) return
    const timer = window.setInterval(() => {
      void fetchLoss(undefined, false)
    }, 3000)
    return () => window.clearInterval(timer)
  }, [live, fetchLoss])

  const series = useMemo<SeriesPoint[]>(() => {
    const pts = data?.points ?? []
    if (!pts.length) return []
    const raw: SeriesPoint[] = pts.map((p) => {
      if (selectedSub !== 'total' && p.sub && p.sub[selectedSub]) {
        const [tr, va] = p.sub[selectedSub]
        return { x: p.x, train: tr, val: va }
      }
      return { x: p.x, train: p.train_loss, val: p.val_loss }
    })
    if (!smooth) return raw
    const trSmoothed = applyEma(
      raw.map((p) => p.train),
      0.7,
    )
    const vaSmoothed = applyEma(
      raw.map((p) => p.val),
      0.5,
    )
    return raw.map((p, i) => ({
      x: p.x,
      train: trSmoothed[i],
      val: vaSmoothed[i],
    }))
  }, [data, selectedSub, smooth])

  const stats = useMemo(() => {
    let latestTrain: number | null = null
    let latestVal: number | null = null
    let bestVal: number | null = null
    let bestValX: number | null = null
    for (const p of series) {
      if (p.train !== null) latestTrain = p.train
      if (p.val !== null) {
        latestVal = p.val
        if (bestVal === null || p.val < bestVal) {
          bestVal = p.val
          bestValX = p.x
        }
      }
    }
    return {
      latestX: series.length ? series[series.length - 1].x : null,
      latestTrain,
      latestVal,
      bestVal,
      bestValX,
      count: data?.summary?.total_points ?? series.length,
      updatedAt: data?.summary?.updated_at ?? '',
    }
  }, [series, data])

  // SVG 坐标系参数
  const W = 760
  const H = 310
  const PAD_L = 58
  const PAD_R = 18
  const PAD_T = 16
  const PAD_B = 34
  const plotW = W - PAD_L - PAD_R
  const plotH = H - PAD_T - PAD_B

  const chart = useMemo(() => {
    if (!series.length) return null

    const xs = series.map((p) => p.x)
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const spanX = maxX > minX ? maxX - minX : 1

    const yValues: number[] = []
    for (const p of series) {
      if (showTrain && p.train !== null && (!logScale || p.train > 0)) yValues.push(p.train)
      if (showVal && p.val !== null && (!logScale || p.val > 0)) yValues.push(p.val)
    }
    if (!yValues.length) return null

    const transformY = (v: number) => (logScale ? Math.log10(Math.max(v, 1e-12)) : v)
    const invY = (t: number) => (logScale ? Math.pow(10, t) : t)

    const tVals = yValues.map(transformY)
    let minT = Math.min(...tVals)
    let maxT = Math.max(...tVals)
    if (Math.abs(maxT - minT) < 1e-9) {
      const pad = Math.abs(minT) * 0.1 || 0.5
      minT -= pad
      maxT += pad
    } else {
      const pad = (maxT - minT) * 0.08
      minT -= pad
      maxT += pad
    }

    const xToPx = (x: number) => PAD_L + ((x - minX) / spanX) * plotW
    const yToPx = (v: number) => {
      const t = transformY(v)
      return PAD_T + (1 - (t - minT) / (maxT - minT)) * plotH
    }

    const buildPath = (pts: Array<{ x: number; y: number }>) =>
      pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ')

    const trainCoords: Array<{ idx: number; x: number; y: number; rawX: number; rawY: number }> = []
    const valCoords: Array<{ idx: number; x: number; y: number; rawX: number; rawY: number }> = []

    series.forEach((p, idx) => {
      const px = xToPx(p.x)
      if (showTrain && p.train !== null && (!logScale || p.train > 0)) {
        trainCoords.push({ idx, x: px, y: yToPx(p.train), rawX: p.x, rawY: p.train })
      }
      if (showVal && p.val !== null && (!logScale || p.val > 0)) {
        valCoords.push({ idx, x: px, y: yToPx(p.val), rawX: p.x, rawY: p.val })
      }
    })

    const yTicks = Array.from({ length: 5 }, (_, i) => {
      const ratio = i / 4
      const t = maxT - ratio * (maxT - minT)
      return {
        y: PAD_T + ratio * plotH,
        label: fmtLoss(invY(t)),
      }
    })

    const xTickCount = Math.min(6, Math.max(2, series.length))
    const xTicks = Array.from({ length: xTickCount }, (_, i) => {
      const ratio = xTickCount === 1 ? 0 : i / (xTickCount - 1)
      const val = minX + ratio * (maxX - minX)
      const rounded = Number.isInteger(minX) && Number.isInteger(maxX) ? Math.round(val) : Number(val.toFixed(2))
      return {
        x: PAD_L + ratio * plotW,
        label: String(rounded),
      }
    })

    return {
      trainCoords,
      valCoords,
      trainPath: buildPath(trainCoords),
      valPath: buildPath(valCoords),
      yTicks,
      xTicks,
      xToPx,
      yToPx,
    }
  }, [series, showTrain, showVal, logScale, plotW, plotH])

  function handleMouseMove(e: React.MouseEvent<SVGSVGElement>) {
    if (!svgRef.current || !series.length || !chart) return
    const rect = svgRef.current.getBoundingClientRect()
    const svgX = ((e.clientX - rect.left) / rect.width) * W
    if (svgX < PAD_L - 8 || svgX > W - PAD_R + 8) {
      setHoverIdx(null)
      return
    }
    let bestIdx = 0
    let bestDist = Infinity
    for (let i = 0; i < series.length; i += 1) {
      const dist = Math.abs(chart.xToPx(series[i].x) - svgX)
      if (dist < bestDist) {
        bestDist = dist
        bestIdx = i
      }
    }
    setHoverIdx(bestIdx)
  }

  const hovered = hoverIdx !== null && series[hoverIdx] ? series[hoverIdx] : null
  const hoveredPxX = hovered && chart ? chart.xToPx(hovered.x) : 0
  const showTrainDots = (chart?.trainCoords.length ?? 0) <= 90
  const showValDots = (chart?.valCoords.length ?? 0) <= 180

  const sampleCmd = `echo '{"epoch": 1, "train_loss": 0.42, "val_loss": 0.39}' >> /data/loss.jsonl`

  return (
    <Modal title={`训练 Loss · ${instance.name}`} onClose={onClose} width="max-w-4xl">
      <div className="space-y-4">
        {/* 顶部工具栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {data && data.sources.length > 0 && (
              <select
                value={selectedSource || data.active_source || ''}
                onChange={(e) => {
                  setSelectedSource(e.target.value)
                  setSelectedSub('total')
                }}
                className="mono h-8 max-w-[340px] rounded-lg border border-line bg-canvas px-2.5 text-[11px] text-fg focus:border-accent focus:outline-none"
              >
                {data.sources.map((src) => (
                  <option key={src.id} value={src.id}>
                    {src.label}
                  </option>
                ))}
              </select>
            )}
            {data && data.sub_series.length > 0 && (
              <div className="inline-flex h-8 items-center rounded-lg border border-line bg-canvas p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setSelectedSub('total')}
                  className={`h-full rounded-md px-2.5 transition-colors ${
                    selectedSub === 'total' ? 'bg-panel font-medium text-fg shadow-sm' : 'text-muted hover:text-fg'
                  }`}
                >
                  总 Loss
                </button>
                {data.sub_series.map((sub) => (
                  <button
                    key={sub}
                    type="button"
                    onClick={() => setSelectedSub(sub)}
                    className={`mono h-full rounded-md px-2 transition-colors ${
                      selectedSub === sub ? 'bg-panel font-medium text-fg shadow-sm' : 'text-muted hover:text-fg'
                    }`}
                  >
                    {sub}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              onClick={() => setLive((v) => !v)}
              className="h-8 px-2.5 text-[11px]"
            >
              {live ? (
                <>
                  <span className="h-1.5 w-1.5 rounded-full bg-ok animate-pulse" />
                  <Pause size={12} />
                  实时 3s
                </>
              ) : (
                <>
                  <Play size={12} />
                  已暂停
                </>
              )}
            </Button>
            <Button
              onClick={() => void fetchLoss(undefined, true)}
              className="h-8 px-2.5 text-[11px]"
              title="立即刷新"
            >
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
            </Button>
          </div>
        </div>

        <ErrorLine message={error} />

        {/* 指标概览 */}
        {series.length > 0 && (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="rounded-xl border border-line bg-canvas px-3 py-2.5">
              <div className="text-[10.5px] text-muted">Train Loss</div>
              <div className="mono mt-1 text-[16px] font-semibold text-accent">
                {fmtLoss(stats.latestTrain)}
              </div>
            </div>
            <div className="rounded-xl border border-line bg-canvas px-3 py-2.5">
              <div className="text-[10.5px] text-muted">Val Loss</div>
              <div className="mono mt-1 text-[16px] font-semibold text-ok">
                {fmtLoss(stats.latestVal)}
              </div>
            </div>
            <div className="rounded-xl border border-line bg-canvas px-3 py-2.5">
              <div className="text-[10.5px] text-muted">最优 Val</div>
              <div className="mono mt-1 flex items-baseline gap-1.5">
                <span className="text-[16px] font-semibold text-fg">{fmtLoss(stats.bestVal)}</span>
                {stats.bestValX !== null && (
                  <span className="text-[10px] text-faint">
                    @{stats.bestValX}
                  </span>
                )}
              </div>
            </div>
            <div className="rounded-xl border border-line bg-canvas px-3 py-2.5">
              <div className="text-[10.5px] text-muted">
                {data?.x_label || 'Step'} · 点数
              </div>
              <div className="mono mt-1 flex items-baseline gap-1.5">
                <span className="text-[16px] font-semibold text-fg">{stats.latestX ?? '—'}</span>
                <span className="text-[10px] text-faint">/ {stats.count}</span>
              </div>
            </div>
          </div>
        )}

        {/* 折线图区域 */}
        {chart ? (
          <div className="rounded-xl border border-line bg-canvas p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setShowTrain((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 transition ${
                    showTrain ? 'text-fg' : 'text-faint line-through opacity-50'
                  }`}
                >
                  <span className="h-2 w-2 rounded-full bg-accent" />
                  <span>Train</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowVal((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 transition ${
                    showVal ? 'text-fg' : 'text-faint line-through opacity-50'
                  }`}
                >
                  <span className="h-2 w-2 rounded-full bg-ok" />
                  <span>Val</span>
                </button>
              </div>

              <div className="flex items-center gap-3 text-[11px] text-muted">
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={smooth}
                    onChange={(e) => setSmooth(e.target.checked)}
                    className="accent-accent"
                  />
                  <span>平滑</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={logScale}
                    onChange={(e) => setLogScale(e.target.checked)}
                    className="accent-accent"
                  />
                  <span>对数 Y 轴</span>
                </label>
                {stats.updatedAt && (
                  <span className="mono hidden text-[10px] text-faint sm:inline">{stats.updatedAt}</span>
                )}
              </div>
            </div>

            <div className="relative">
              <svg
                ref={svgRef}
                viewBox={`0 0 ${W} ${H}`}
                className="h-[290px] w-full select-none overflow-visible"
                onMouseMove={handleMouseMove}
                onMouseLeave={() => setHoverIdx(null)}
              >
                {/* 网格线与 Y 轴刻度 */}
                {chart.yTicks.map((tick, idx) => (
                  <g key={idx}>
                    <line
                      x1={PAD_L}
                      y1={tick.y}
                      x2={W - PAD_R}
                      y2={tick.y}
                      stroke="currentColor"
                      strokeDasharray="3 3"
                      className="text-line"
                    />
                    <text
                      x={PAD_L - 8}
                      y={tick.y + 3.5}
                      textAnchor="end"
                      className="mono fill-current text-[10px] text-faint"
                    >
                      {tick.label}
                    </text>
                  </g>
                ))}

                {/* X 轴刻度 */}
                {chart.xTicks.map((tick, idx) => (
                  <g key={idx}>
                    <line
                      x1={tick.x}
                      y1={PAD_T + plotH}
                      x2={tick.x}
                      y2={PAD_T + plotH + 4}
                      stroke="currentColor"
                      className="text-line"
                    />
                    <text
                      x={tick.x}
                      y={H - 12}
                      textAnchor="middle"
                      className="mono fill-current text-[10px] text-faint"
                    >
                      {tick.label}
                    </text>
                  </g>
                ))}

                {/* 坐标轴边框 */}
                <line
                  x1={PAD_L}
                  y1={PAD_T + plotH}
                  x2={W - PAD_R}
                  y2={PAD_T + plotH}
                  stroke="currentColor"
                  className="text-line"
                />

                {/* Train 折线与数据点 */}
                {showTrain && chart.trainPath && (
                  <path
                    d={chart.trainPath}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    className="text-accent"
                  />
                )}
                {showTrain &&
                  showTrainDots &&
                  chart.trainCoords.map((pt) => (
                    <circle
                      key={`tr-${pt.idx}`}
                      cx={pt.x}
                      cy={pt.y}
                      r={2.4}
                      fill="currentColor"
                      className="text-accent"
                    />
                  ))}

                {/* Val 折线与验证点 */}
                {showVal && chart.valPath && (
                  <path
                    d={chart.valPath}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    className="text-ok"
                  />
                )}
                {showVal &&
                  showValDots &&
                  chart.valCoords.map((pt) => (
                    <circle
                      key={`va-${pt.idx}`}
                      cx={pt.x}
                      cy={pt.y}
                      r={3.2}
                      fill="currentColor"
                      stroke="var(--bg-canvas, #ffffff)"
                      strokeWidth="1.2"
                      className="text-ok"
                    />
                  ))}

                {/* Hover 准星 */}
                {hovered && (
                  <g>
                    <line
                      x1={hoveredPxX}
                      y1={PAD_T}
                      x2={hoveredPxX}
                      y2={PAD_T + plotH}
                      stroke="currentColor"
                      strokeDasharray="3 3"
                      className="text-muted"
                    />
                    {showTrain && hovered.train !== null && (!logScale || hovered.train > 0) && (
                      <circle
                        cx={hoveredPxX}
                        cy={chart.yToPx(hovered.train)}
                        r={4.5}
                        fill="currentColor"
                        stroke="var(--bg-canvas, #ffffff)"
                        strokeWidth="1.5"
                        className="text-accent"
                      />
                    )}
                    {showVal && hovered.val !== null && (!logScale || hovered.val > 0) && (
                      <circle
                        cx={hoveredPxX}
                        cy={chart.yToPx(hovered.val)}
                        r={4.8}
                        fill="currentColor"
                        stroke="var(--bg-canvas, #ffffff)"
                        strokeWidth="1.5"
                        className="text-ok"
                      />
                    )}
                  </g>
                )}
              </svg>

              {/* 悬浮数值卡片 */}
              {hovered && (
                <div
                  className="pointer-events-none absolute top-2 z-10 rounded-lg border border-line bg-panel/95 px-2.5 py-2 text-[11px] shadow-lg backdrop-blur"
                  style={{
                    left: hoveredPxX > W * 0.62 ? undefined : `calc(${(hoveredPxX / W) * 100}% + 12px)`,
                    right: hoveredPxX > W * 0.62 ? `calc(${((W - hoveredPxX) / W) * 100}% + 12px)` : undefined,
                  }}
                >
                  <div className="mono mb-1 text-[10px] text-faint">
                    {data?.x_label || 'Step'} {hovered.x}
                  </div>
                  {showTrain && (
                    <div className="mono flex items-center justify-between gap-4">
                      <span className="text-accent">Train</span>
                      <span className="font-medium text-fg">{fmtLoss(hovered.train)}</span>
                    </div>
                  )}
                  {showVal && (
                    <div className="mono flex items-center justify-between gap-4">
                      <span className="text-ok">Val</span>
                      <span className="font-medium text-fg">{fmtLoss(hovered.val)}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-line bg-canvas px-5 py-10 text-center">
            <div className="text-[13px] font-medium text-fg">
              {loading ? '读取中…' : '暂无训练 Loss 数据'}
            </div>
            {!loading && (
              <div className="mx-auto mt-4 max-w-xl space-y-2 text-left">
                <div className="text-[11px] text-muted">
                  自动识别 /data 下 YOLO results.csv、HuggingFace trainer_state.json 及 loss.jsonl
                </div>
                <div className="flex items-center gap-2 rounded-lg border border-line bg-panel px-3 py-2">
                  <code className="mono min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-[10.5px] text-fg">
                    {sampleCmd}
                  </code>
                  <CopyButton text={sampleCmd} label="复制" />
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}
