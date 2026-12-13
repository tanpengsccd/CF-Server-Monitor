import { HISTORY } from './constants.js'

export const getChartTimestamp = (point) => {
  const ts = Number(point?.x ?? point)
  return Number.isFinite(ts) ? ts : 0
}

export const createChartPoint = (timestamp, y) => ({
  x: String(timestamp),
  y: Number.isFinite(y) ? y : null
})

export const syncChartLabels = (chart) => {
  if (!chart) return
  const seen = new Set()
  const labels = []
  for (const dataset of chart.data.datasets || []) {
    for (const point of dataset.data || []) {
      const ts = getChartTimestamp(point)
      if (!ts) continue
      const label = String(ts)
      if (!seen.has(label)) {
        seen.add(label)
        labels.push(label)
      }
    }
  }
  labels.sort((a, b) => Number(a) - Number(b))
  chart.data.labels = labels
}

export function historySeries(currentHours, config, markChart) {
  // ≤1h: gap超过5分钟断线; >1h: 按 long_history_points 计算采样间隔，允许点落在桶内不同位置造成的正常漂移
  const getHistoryGapBreakMs = (hours = currentHours.value) => {
    if (hours <= 1) return 5 * 60 * 1000
    const configuredPoints = Number(config.value?.long_history_points)
    const samplePoints = HISTORY.LONG_RANGE_POINT_OPTIONS.includes(configuredPoints)
      ? configuredPoints
      : HISTORY.DEFAULT_LONG_RANGE_POINTS
    const expectedIntervalMs = Math.ceil(hours * 60 * 60 * 1000 / samplePoints)
    return Math.max(5 * 60 * 1000, expectedIntervalMs * 1.9)
  }

  const shouldBreakGap = (prevPoint, nextPoint) => {
    if (!prevPoint || !nextPoint) return false
    const prevTime = Number(prevPoint.x)
    const nextTime = Number(nextPoint.x)
    if (!Number.isFinite(prevTime) || !Number.isFinite(nextTime)) return false
    const gap = nextTime - prevTime
    const breakThreshold = getHistoryGapBreakMs()
    return gap > breakThreshold
  }

  const appendPointWithGapBreak = (data, point) => {
    const previous = data.at(-1)
    if (previous && previous.y !== null && shouldBreakGap(previous, point)) {
      data.push(createChartPoint((getChartTimestamp(previous) + getChartTimestamp(point)) / 2, null))
    }
    data.push(point)
    return data
  }

  const getLastDatasetTimestamp = (data) => {
    if (!Array.isArray(data)) return 0
    for (let i = data.length - 1; i >= 0; i--) {
      const x = getChartTimestamp(data[i])
      if (Number.isFinite(x)) return x
    }
    return 0
  }

  const updateChartDataset = (chart, datasetIndex, dataPoints, yAccessor) => {
    if (!chart) return

    const dataset = chart.data.datasets[datasetIndex]
    if (!dataset) return

    // uniqueHistory already sorted and de-duplicated every series together.
    const points = []
    for (const row of dataPoints) {
      appendPointWithGapBreak(points, createChartPoint(row.timestamp, yAccessor(row)))
    }
    dataset.data = points
    markChart(chart)
  }

  const percentAccessor = (usedField, totalField) => (d) => {
    const total = parseFloat(d[totalField]) || 0
    return total === 0 ? null : (parseFloat(d[usedField]) / total) * 100
  }

  const fieldAccessor = (field, allowZero = false) => (d) => {
    const val = parseFloat(d[field])
    if (Number.isNaN(val)) return null
    return allowZero ? val : (val > 0 ? val : null)
  }

  return { appendPointWithGapBreak, getLastDatasetTimestamp, updateChartDataset, percentAccessor, fieldAccessor }
}
