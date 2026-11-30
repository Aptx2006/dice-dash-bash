export interface CameraFitInput {
  boardWidth: number
  boardHeight: number
  yaw: number
  pitch: number
  verticalFov: number
  aspect: number
  objectHeight?: number
  boardMargin?: number
  padding?: number
  minRadius?: number
  /** 占视口宽/高的比例，用于避让覆盖在棋盘上的控件。 */
  insets?: { left?: number; right?: number; top?: number; bottom?: number }
}

export interface CameraFit {
  radius: number
  target: { x: number; y: number; z: number }
}

/** 固定角度下，将棋格包围盒放入可用透视视锥，不包含装饰底座。 */
export function calculateBoardFit(input: CameraFitInput): CameraFit {
  const boardMargin = input.boardMargin ?? 0.7
  const objectHeight = input.objectHeight ?? 2.1
  const padding = input.padding ?? 1.12
  const minRadius = input.minRadius ?? 0
  const { left = 0, right = 0, top = 0, bottom = 0 } = input.insets ?? {}
  const positive = [input.boardWidth, input.boardHeight, input.aspect, input.verticalFov]
  const nonnegative = [boardMargin, objectHeight, minRadius, left, right, top, bottom]
  if (positive.some(value => !Number.isFinite(value) || value <= 0)
    || nonnegative.some(value => !Number.isFinite(value) || value < 0)
    || !Number.isFinite(input.yaw) || !Number.isFinite(input.pitch)
    || !Number.isFinite(padding) || padding < 1 || input.verticalFov >= Math.PI
    || left + right >= 1 || top + bottom >= 1) {
    throw new RangeError('棋盘与相机参数必须有限，且可用视口不能为空')
  }

  const sy = Math.sin(input.yaw), cy = Math.cos(input.yaw)
  const sp = Math.sin(input.pitch), cp = Math.cos(input.pitch)
  const horizontal = { x: cy, y: 0, z: -sy }
  const vertical = { x: -sp * sy, y: cp, z: -sp * cy }
  const normal = { x: cp * sy, y: sp, z: cp * cy }
  const halfX = input.boardWidth / 2 + boardMargin
  const halfZ = input.boardHeight / 2 + boardMargin

  const points = [-halfX, halfX].flatMap(x => [-halfZ, halfZ].flatMap(z =>
    [0, objectHeight].map(y => ({
      horizontal: x * horizontal.x + z * horizontal.z,
      vertical: x * vertical.x + y * vertical.y + z * vertical.z,
      depth: x * normal.x + y * normal.y + z * normal.z,
    })),
  ))
  const tanV = Math.tan(input.verticalFov / 2) / padding
  const tanH = tanV * input.aspect
  const axes = [
    { key: 'horizontal' as const, low: (-1 + 2 * left) * tanH, high: (1 - 2 * right) * tanH },
    { key: 'vertical' as const, low: (-1 + 2 * bottom) * tanV, high: (1 - 2 * top) * tanV },
  ]

  // 每个角点的实际深度不同。求出使全部投影约束有共同注视点的最短距离。
  let radius = Math.max(minRadius, ...points.map(point => point.depth + 0.11))
  for (const { key, low, high } of axes) {
    for (const a of points) for (const b of points) {
      radius = Math.max(radius, (a[key] - b[key] + a.depth * high - b.depth * low) / (high - low))
    }
  }
  const offsets = axes.map(({ key, low, high }) => {
    const lower = Math.max(...points.map(point => point[key] - (radius - point.depth) * high))
    const upper = Math.min(...points.map(point => point[key] - (radius - point.depth) * low))
    return (lower + upper) / 2
  })
  return {
    radius,
    target: {
      x: horizontal.x * offsets[0]! + vertical.x * offsets[1]!,
      y: vertical.y * offsets[1]!,
      z: horizontal.z * offsets[0]! + vertical.z * offsets[1]!,
    },
  }
}

/** 距离兼容接口；渲染时应同时应用 calculateBoardFit 返回的注视点。 */
export function calculateBoardFitRadius(input: CameraFitInput): number {
  return calculateBoardFit(input).radius
}
