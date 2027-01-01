import assert from "node:assert/strict";
import test from "node:test";
import { gridDay } from "../web/lib/calendarGrid";
import { midnight, stamp } from "../src/calendar/personal";

test("纽约春秋换时周与普通周，点击、投影和拖动共用本地刻度", () => {
  const zone = "America/New_York";
  for (const [date, hours] of [["2026-03-08",23],["2026-11-01",25],["2026-05-17",24]] as const) {
    const start = midnight(date, zone);
    const axis = gridDay(start, zone, true);
    assert.equal(axis.minutes, 1440);
    assert.equal(stamp(axis.choices(600)[0], zone).slice(0,16), date+"T10:00");
    for (let m=0;m<1440;m+=15) {
      for (const instant of axis.choices(m)) assert.equal(axis.position(instant),m);
    }
    const day = gridDay(start, zone, false);
    assert.equal(day.minutes, hours*60);
    assert.equal(axis.choices(120).length,hours===23?0:1);
    assert.equal(axis.choices(60).length,hours===25?2:1);
    assert.equal(axis.exceptions.length,hours===24?0:1);
    if (hours===25) assert.equal(day.position(axis.choices(60)[1]),120);
  }
});

test("跨回拨事件的周视图分列和高度均保留实际时长", () => {
  for (const week of [true,false]) {
    const axis = gridDay(Date.parse("2026-11-01T00:00-04:00"),"America/New_York",week);
    for (const [time,minutes] of [["01:15",60],["01:45",30]] as const) {
      const {top,bottom} = axis.project(Date.parse("2026-11-01T"+time+"-04:00"),Date.parse("2026-11-01T01:15-05:00"));
      assert.equal(bottom-top,minutes);
    }
  }
});
