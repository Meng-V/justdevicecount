// Counting area on each floor, in the map's coordinate units (the same for CMX
// and Cisco Spaces, which takes its maps from CMX).  Devices outside the box
// are not counted.  Shared by the CMX collector (modules/app_core.js) and the
// Spaces parallel run (modules/spacesShadow.js) so both count the same areas.

const KING_FLOOR_BOUNDS = {
  ground: { minX: 10,  maxX: 314, minY: 36, maxY: 190 },
  first:  { minX: 16,  maxX: 314, minY: 29, maxY: 190 },
  second: { minX: 10,  maxX: 314, minY: 36, maxY: 190 },
  third:  { minX: 10,  maxX: 314, minY: 36, maxY: 190 },
};

// The first-floor box covers only part of the Rec's first floor.
const REC_FLOOR_BOUNDS = {
  ground: { minX: 10,  maxX: 300, minY: 20,  maxY: 214 },
  first:  { minX: 190, maxX: 425, minY: 25,  maxY: 270 },
};

module.exports = { KING_FLOOR_BOUNDS, REC_FLOOR_BOUNDS };
