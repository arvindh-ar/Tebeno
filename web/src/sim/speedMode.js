/**
 * Riding mode selection with hysteresis (FR-03).
 *
 * Enter Highway Safety Mode ABOVE 70 km/h, leave it BELOW 60 km/h. The gap
 * between the two thresholds is the whole point: Chennai stop-start traffic
 * oscillates around 65 km/h, and a single threshold would flicker the mode -
 * and with it the entire button layout - several times a minute while the
 * rider is moving. SRS test plan item 5 tests exactly this.
 */

export const ENTER_HIGHWAY_KMH = 70;
export const EXIT_HIGHWAY_KMH = 60;

export const MODES = { CITY: 'city', HIGHWAY: 'highway' };

/**
 * @param {string} currentMode  the mode right now
 * @param {number} speedKmh
 * @returns {string} the mode after applying hysteresis
 */
export function nextMode(currentMode, speedKmh) {
  if (currentMode === MODES.HIGHWAY) {
    // Stay in Highway until clearly back down into city speeds.
    return speedKmh < EXIT_HIGHWAY_KMH ? MODES.CITY : MODES.HIGHWAY;
  }
  return speedKmh > ENTER_HIGHWAY_KMH ? MODES.HIGHWAY : MODES.CITY;
}

/** True while the rider is stopped - FR-29 only allows editing places here. */
export const isStationary = (speedKmh) => speedKmh < 3;
