// The building layout's geometry rules (public/plan-rules.js): nothing may be
// moved or resized onto something else, and an overlap that already exists
// never traps the user.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAM_R, PLOT, cameraPoint, changeFits, constrainBuilding, constrainRoom, markerAt,
  nearestSpot, outsideSpots, planProblems, roomLimits, roomRect, roomSpots,
} from '../public/plan-rules.js';

const plan = (extra = {}) => ({
  building: { x: 12, y: 14, w: 76, h: 72 },
  rooms: [
    { id: 'a', x: 4, y: 6, w: 44, h: 30 },
    { id: 'b', x: 52, y: 6, w: 44, h: 30 },
  ],
  cameras: [],
  ...extra,
});

test('a tidy plan has no problems', () => {
  assert.equal(planProblems(plan()).size, 0);
});

test('a room may not be moved onto another room, but may be moved off it', () => {
  const tidy = plan();
  const onTop = plan();
  onTop.rooms[1].x = 30;
  assert.equal(changeFits(tidy, onTop), false);
  const lessOnTop = plan();
  lessOnTop.rooms[1].x = 40;
  assert.equal(changeFits(onTop, lessOnTop), true, 'moving apart is always allowed');
  assert.equal(changeFits(lessOnTop, onTop), false, 'moving further on is not');
});

test('rooms that only share a wall do not overlap', () => {
  const touching = plan();
  touching.rooms[1].x = 48;
  assert.equal(planProblems(touching).size, 0);
});

test('a camera stays inside its room however small the room gets', () => {
  const model = plan({ cameras: [{ id: 'c', roomId: 'a', x: 100, y: 0 }] });
  for (const w of [44, 30, 14]) {
    model.rooms[0].w = w;
    const rect = roomRect(model.building, model.rooms[0]);
    const point = cameraPoint(model, model.cameras[0]);
    assert.ok(point.x <= rect.x + rect.w - CAM_R && point.x >= rect.x + CAM_R);
    assert.ok(point.z >= rect.z + CAM_R && point.z <= rect.z + rect.d - CAM_R);
  }
});

test('two cameras may not stand on the same spot', () => {
  const apart = plan({ cameras: [{ id: 'c', roomId: 'a', x: 25, y: 50 }, { id: 'd', roomId: 'a', x: 75, y: 50 }] });
  assert.equal(planProblems(apart).size, 0);
  const together = plan({ cameras: [{ id: 'c', roomId: 'a', x: 25, y: 50 }, { id: 'd', roomId: 'a', x: 27, y: 50 }] });
  assert.equal(changeFits(apart, together), false);
  // Cameras in different rooms are separated by walls and never collide.
  const neighbours = plan({ cameras: [{ id: 'c', roomId: 'a', x: 100, y: 50 }, { id: 'd', roomId: 'b', x: 0, y: 50 }] });
  assert.equal(planProblems(neighbours).size, 0);
});

test('the building may not be moved or grown over an outside camera', () => {
  const model = plan({ cameras: [{ id: 'o', roomId: null, x: 5, y: 50 }] });
  assert.equal(planProblems(model).size, 0);
  const moved = plan({ cameras: model.cameras });
  moved.building.x = 3;
  assert.equal(changeFits(model, moved), false);
});

test('every wall position is inside the room and clear of the walls', () => {
  const model = plan();
  for (const room of model.rooms) {
    const rect = roomRect(model.building, room);
    const spots = roomSpots(rect);
    assert.equal(spots.length, 12);
    for (const spot of spots) {
      const camera = { id: 'c', roomId: room.id, ...spot };
      const point = cameraPoint(model, camera);
      // A spot is where the camera really stands: nothing had to push it back in.
      assert.ok(Math.abs(point.x - (rect.x + spot.x / 100 * rect.w)) < 0.01);
      assert.ok(Math.abs(point.z - (rect.z + spot.y / 100 * rect.d)) < 0.01);
      assert.deepEqual(markerAt(model, camera, point), { x: spot.x, y: spot.y });
    }
    assert.equal(nearestSpot(spots, spots[7]), 7);
    assert.equal(nearestSpot(spots, { x: spots[3].x - 3, y: spots[3].y + 2 }), 3);
  }
});

test('outside positions are on the lawn and off the building', () => {
  for (const building of [{ x: 12, y: 14, w: 76, h: 72 }, { x: 2, y: 8, w: 85, h: 80 }, { x: 40, y: 40, w: 25, h: 30 }]) {
    const spots = outsideSpots(building);
    assert.equal(spots.length, 12);
    for (const spot of spots) {
      assert.ok(spot.x > 0 && spot.x < 100 && spot.y > 0 && spot.y < 100);
    }
  }
  // With room around it, every position is clear of the walls.
  const model = plan({ building: { x: 30, y: 30, w: 40, h: 40 }, rooms: [] });
  for (const spot of outsideSpots(model.building)) {
    assert.equal(planProblems({ ...model, cameras: [{ id: 'o', roomId: null, ...spot }] }).size, 0);
  }
});

test('sizes are kept within the limits the server also enforces', () => {
  const building = constrainBuilding({ x: -5, y: 0, w: 500, h: 1 });
  assert.ok(building.x >= 2 && building.y >= 8);
  assert.ok(building.w <= 85 && building.x + building.w <= 98);
  assert.ok(building.h >= 25 && building.h / 100 * PLOT.d >= 30 - 0.01);
  const limits = roomLimits({ x: 40, y: 40, w: 25, h: 30 });
  assert.ok(limits.minW >= 14 && limits.minH >= 18);
  const room = constrainRoom({ x: 99, y: -4, w: 1, h: 300 }, limits);
  assert.ok(room.x + room.w <= 100 && room.y === 0 && room.y + room.h <= 100);
  assert.ok(room.w >= limits.minW && room.h >= limits.minH);
});
