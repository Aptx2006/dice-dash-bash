import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PerspectiveCamera, Vector3 } from 'three'
import { calculateBoardFit, calculateBoardFitRadius, type CameraFitInput } from '../src/rendering/cameraFit.ts'
import { MAPS, TUTORIAL_MAP } from '../src/game/maps.ts'

const base = {
  boardWidth: 10,
  boardHeight: 10,
  yaw: 8 * Math.PI / 180,
  pitch: 54 * Math.PI / 180,
  verticalFov: 38 * Math.PI / 180,
}

test('相机适配：窄屏需要比宽屏拉得更远', () => {
  const wide = calculateBoardFitRadius({ ...base, aspect: 16 / 9 })
  const narrow = calculateBoardFitRadius({ ...base, aspect: 3 / 4 })
  assert.ok(narrow > wide)
})

test('相机适配：更大的棋盘需要更远的镜头距离', () => {
  const small = calculateBoardFitRadius({ ...base, aspect: 16 / 9 })
  const large = calculateBoardFitRadius({
    ...base,
    boardWidth: 16,
    boardHeight: 14,
    aspect: 16 / 9,
  })
  assert.ok(large > small)
})

// 用真正的渲染器投影矩阵验证屏幕边界，不复写适配算法的公式。
function projectCorners(input: CameraFitInput, radiusScale = 1) {
  const fit = calculateBoardFit(input)
  const target = new Vector3(fit.target.x, fit.target.y, fit.target.z)
  const camera = new PerspectiveCamera(input.verticalFov * 180 / Math.PI, input.aspect, 0.1, 10000)
  camera.position.set(
    Math.cos(input.pitch) * Math.sin(input.yaw),
    Math.sin(input.pitch),
    Math.cos(input.pitch) * Math.cos(input.yaw),
  ).multiplyScalar(fit.radius * radiusScale).add(target)
  camera.lookAt(target)
  camera.updateMatrixWorld()
  const halfX = input.boardWidth / 2 + (input.boardMargin ?? 0.7)
  const halfZ = input.boardHeight / 2 + (input.boardMargin ?? 0.7)
  return [-halfX, halfX].flatMap(x => [-halfZ, halfZ].flatMap(z =>
    [0, input.objectHeight ?? 2.1].map(y => new Vector3(x, y, z).project(camera)),
  ))
}

function fits(input: CameraFitInput, radiusScale = 1) {
  const { left = 0, right = 0, top = 0, bottom = 0 } = input.insets ?? {}
  const tolerance = 1e-9
  return projectCorners(input, radiusScale).every(point =>
    point.x >= -1 + 2 * left - tolerance && point.x <= 1 - 2 * right + tolerance
    && point.y >= -1 + 2 * bottom - tolerance && point.y <= 1 - 2 * top + tolerance
    && point.z > -1 && point.z < 1,
  )
}

test('相机适配：三张竞速图和教学图的全部棋格在桌面、竖屏和短横屏可用区域内', () => {
  for (const map of [...MAPS, TUTORIAL_MAP]) {
    for (const [width, height] of [[1280, 533], [375, 548], [812, 223], [320, 180]]) {
      const input = {
        ...base, boardWidth: map.grid[0]!.length, boardHeight: map.grid.length,
        aspect: width! / height!, boardMargin: 0, objectHeight: 0.7, padding: 1.02,
        insets: { left: 8 / width!, right: 8 / width!, top: 48 / height!, bottom: 8 / height! },
      }
      assert.ok(fits(input), `${map.id} @ ${width}×${height}`)
    }
  }
})

test('相机适配：包含高度与边距，支持非对称遮挡和不同固定角度', () => {
  for (const yaw of [-0.45, 0, 0.14, 0.8]) for (const pitch of [0.5, 0.94, 1.2]) {
    const input = { ...base, yaw, pitch, aspect: 0.7,
      insets: { top: 0.12, bottom: 0.04, left: 0.18, right: 0.03 } }
    assert.ok(fits(input))
  }
  assert.ok(fits({ ...base, aspect: 1, minRadius: 80 }))
})

test('相机适配：在固定角度与边距下尽量放大，而非依赖大幅留白', () => {
  const input = { ...base, boardWidth: 11, boardHeight: 11, aspect: 1280 / 533,
    padding: 1, boardMargin: 0, objectHeight: 0.7, insets: { top: 0.09, bottom: 0.015 } }
  assert.ok(fits(input))
  assert.equal(fits(input, 0.999), false, '再靠近会截断至少一个棋格角点')
})

test('相机适配：拒绝空视口和非有限参数，避免传播无效相机坐标', () => {
  for (const extra of [{ aspect: 0 }, { boardWidth: NaN }, { pitch: Infinity },
    { padding: 0.5 }, { insets: { top: 0.7, bottom: 0.3 } }, { insets: { left: -0.1 } }]) {
    assert.throws(() => calculateBoardFit({ ...base, aspect: 1, ...extra }), RangeError)
  }
})
