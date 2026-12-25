import { describe, expect, it } from 'vitest'
import { withoutCo2 } from './co2'

describe('withoutCo2', () => {
  it('replaces CO₂ on either axis, avoiding the other axis', () => {
    expect([
      withoutCo2('temp', 'co2'),
      withoutCo2('humid', 'co2'),
      withoutCo2('co2', 'none'),
      withoutCo2('co2', 'temp'),
      withoutCo2('co2', 'humid'),
      withoutCo2('co2', 'voc'),
    ]).toEqual([
      { l: 'temp', r: 'humid' },
      { l: 'humid', r: 'none' },
      { l: 'temp', r: 'none' },
      { l: 'humid', r: 'temp' },
      { l: 'temp', r: 'humid' },
      { l: 'temp', r: 'voc' },
    ])
  })

  it('leaves axes without CO₂ alone', () => {
    expect([withoutCo2('pm25', 'voc'), withoutCo2('temp', 'none')]).toEqual([
      { l: 'pm25', r: 'voc' },
      { l: 'temp', r: 'none' },
    ])
  })
})
