import { differenceInMinutes, parseISO, format, subHours, addMinutes, isAfter, isBefore, addHours, subMinutes, startOfDay, endOfDay, startOfWeek, endOfWeek } from 'date-fns';
import type { RawPunch, ProcessedAttendance, Settings, Employee, ShiftAssignment, AttendanceException } from '../types';
import { generateId, normalizeEmployeeId } from './utils';
import {
  buildHolidayMasterMap,
  extractPunchDateKey,
  isNightShiftOvernightOutPunch,
  toExactLocalWallClock,
} from './holidayValidation';

export function detectExceptions(
  processed: ProcessedAttendance[],
  employees: Employee[],
  settings: Settings
): AttendanceException[] {
  const exceptions: AttendanceException[] = [];
  const shiftMap = new Map(settings.shifts?.map(s => [s.id, s]) || []);
  const holidayMasterMap = buildHolidayMasterMap([], settings.holidays || []);
  const holidayPolicy = settings.holidayPunchPolicy || 'prevent_overlaps';

  processed.forEach(p => {
    const holiday = holidayMasterMap.get(p.date);
    if (holiday) {
      const isLocked = holidayPolicy === 'block_all' || Boolean(holiday.preventPunches);
      if (isLocked && p.rawLogs.length > 0) {
        exceptions.push({
          id: `ex_${p.id}_hol_locked`,
          employeeId: p.employeeId,
          date: p.date,
          type: 'Holiday Punch Overlap',
          description: `${p.rawLogs.length} punch log(s) blocked on locked Public Holiday "${holiday.name}". Auto-marked Public Holiday.`,
          severity: 'high',
          status: 'pending'
        });
      } else if (p.rawLogs.length > p.logs.length) {
        const dropped = p.rawLogs.length - p.logs.length;
        exceptions.push({
          id: `ex_${p.id}_hol_dup`,
          employeeId: p.employeeId,
          date: p.date,
          type: 'Holiday Punch Overlap',
          description: `Prevented ${dropped} overlapping duplicate/colliding punch(es) on Public Holiday "${holiday.name}".`,
          severity: 'medium',
          status: 'pending'
        });
      } else if (p.status !== 'Public Holiday' && p.status !== 'Holiday' && p.status !== 'PPH') {
        exceptions.push({
          id: `ex_${p.id}_hol_stat`,
          employeeId: p.employeeId,
          date: p.date,
          type: 'Holiday Punch Overlap',
          description: `Status "${p.status}" conflicts with Public Holiday "${holiday.name}" (${p.date}).`,
          severity: 'high',
          status: 'pending'
        });
      }
    }
    // 1. SPF (Single Punch Found)
    if (p.status === 'SPF') {
      exceptions.push({
        id: `ex_${p.id}_spf`,
        employeeId: p.employeeId,
        date: p.date,
        type: 'SPF',
        description: 'Single punch detected. Missing either In or Out punch.',
        severity: 'medium',
        status: 'pending'
      });
    }

    // 2. Short Hours
    if (p.workingHours > 0 && p.expectedHours && p.workingHours < p.expectedHours * 0.5 && p.workingHours < 4) {
      exceptions.push({
        id: `ex_${p.id}_short`,
        employeeId: p.employeeId,
        date: p.date,
        type: 'Short Hours',
        description: `Working hours (${p.workingHours}h) are less than 50% of shift (${p.expectedHours}h).`,
        severity: 'medium',
        status: 'pending'
      });
    }

    // 3. Excessively Long Hours
    if (p.workingHours > 16) {
      exceptions.push({
        id: `ex_${p.id}_long`,
        employeeId: p.employeeId,
        date: p.date,
        type: 'Long Hours',
        description: `Working hours (${p.workingHours}h) are abnormally high. Potentially missed out punch from previous day.`,
        severity: 'high',
        status: 'pending'
      });
    }

    // 4. Duplicate/Extra Punches
    if (p.rawLogs.length > 10) {
      exceptions.push({
        id: `ex_${p.id}_extra`,
        employeeId: p.employeeId,
        date: p.date,
        type: 'Duplicate Punch',
        description: `Excessive number of punches (${p.rawLogs.length}) detected for a single day.`,
        severity: 'low',
        status: 'pending'
      });
    }

    // 5. Punch Outside Shift
    if (p.firstPunch && p.shiftId) {
      const shift = shiftMap.get(p.shiftId);
      if (shift) {
        const [h, m] = shift.startTime.split(':').map(Number);
        const [y, mon, d] = p.date.split('-').map(Number);
        const expectedStart = new Date(y, mon - 1, d, h, m, 0);
        const firstPunch = parseISO(p.firstPunch);
        
        const diff = Math.abs(differenceInMinutes(firstPunch, expectedStart));
        if (diff > 240) { // More than 4 hours early/late
          exceptions.push({
            id: `ex_${p.id}_timing`,
            employeeId: p.employeeId,
            date: p.date,
            type: 'Punch Outside Shift',
            description: `First punch is too far (${Math.round(diff/60)}h) from scheduled shift start.`,
            severity: 'medium',
            status: 'pending'
          });
        }
      }
    }
  });

  return exceptions;
}

// Helper to get shift start for an employee on a given date (Returns Local Date)
function getShiftStart(id: string, dateStr: string, employees: Employee[], settings: Settings, shiftAssignments: ShiftAssignment[]) {
  const emp = employees.find(e => e.id === id);
  const assignment = shiftAssignments.find(a => a.employeeId === id && a.date === dateStr);
  
  // Try to find shift by ID, or fallback to employee's default shift, or final system fallback
  let shift = settings.shifts?.find(s => s.id === (assignment?.shiftId || emp?.shiftId));
  
  // If no shift found by ID, try a fuzzy match by name if stored or just use first available shift if it's the only one
  if (!shift && settings.shifts && settings.shifts.length > 0) {
    // If employee has a shift name but no valid ID, try to find by name (case insensitive)
    const empShiftName = (assignment?.shiftId || emp?.shiftId); 
    if (empShiftName) {
      shift = settings.shifts.find(s => s.name?.toLowerCase() === empShiftName.toLowerCase() || s.id === empShiftName);
    }
  }

  const startTime = shift?.startTime || settings.shiftStartTime || '09:00';
  const [h, m] = startTime.split(':').map(Number);
  const [y, month, day] = dateStr.split('-').map(Number);
  const expectedStart = new Date(y, month - 1, day, h, m, 0);
  
  return { expectedStart, shift };
}

export function processPunches(
  punches: RawPunch[],
  employees: Employee[],
  settings: Settings,
  shiftAssignments: ShiftAssignment[] = []
): ProcessedAttendance[] {
  if (employees.length === 0) return [];

  const empMap = new Map(employees.map(e => [e.id, e]));
  const assignmentMap = new Map(shiftAssignments.map(a => [`${normalizeEmployeeId(a.employeeId)}_${a.date}`, a]));
  const shiftMap = new Map(settings.shifts?.map(s => [s.id, s]) || []);
  const shiftNameMap = new Map(settings.shifts?.map(s => [s.name?.toLowerCase() || '', s]) || []);
  const holidayMasterMap = buildHolidayMasterMap([], settings.holidays || []);
  const holidayPolicy = settings.holidayPunchPolicy || 'prevent_overlaps';

  const toExactLocalTimeString = (dt: string | undefined | null): string => toExactLocalWallClock(dt);

  // Deduplicate and sort all punches globally first for optimization
  const sortedPunches = Array.from(new Map(punches.map(p => [p.employeeId + toExactLocalTimeString(p.punchDatetime), p])).values())
    .map(p => {
      const cleanIso = toExactLocalTimeString(p.punchDatetime);
      const m = cleanIso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
      let t = NaN;
      if (m) {
        t = new Date(
          Number(m[1]),
          Number(m[2]) - 1,
          Number(m[3]),
          Number(m[4]),
          Number(m[5]),
          Number(m[6] || 0)
        ).getTime();
      } else {
        t = new Date(cleanIso).getTime();
      }
      return { ...p, punchDatetime: cleanIso, _time: isNaN(t) ? 0 : t };
    })
    .filter(p => p._time > 0)
    .sort((a, b) => a._time - b._time);

  // Group punches by employee AND date for faster lookup
  const punchesByEmpAndDate = new Map<string, Map<string, typeof sortedPunches>>();
  sortedPunches.forEach(p => {
    const normId = normalizeEmployeeId(p.employeeId);
    const empPunches = punchesByEmpAndDate.get(normId) || new Map<string, typeof sortedPunches>();
    const cleanIso = p.punchDatetime;
    const dateStr = cleanIso.includes('T') ? cleanIso.split('T')[0] : cleanIso.split(' ')[0];
    
    // We need to be careful with night shifts - a punch at 1 AM on the 10th might belong to the 9th.
    // However, for grouping, we first group by literal date.
    const dateList = empPunches.get(dateStr) || [];
    dateList.push(p);
    empPunches.set(dateStr, dateList);
    punchesByEmpAndDate.set(normId, empPunches);
  });

  const finalStartDate = settings.calculationStartDate ? startOfDay(parseISO(settings.calculationStartDate)) : null;
  const finalEndDate = settings.calculationEndDate ? endOfDay(parseISO(settings.calculationEndDate)) : null;

  // Determine date range for reporting
  let startMs = Date.now();
  let endMs = Date.now();

  const todayEnd = endOfDay(new Date()).getTime();
  const lastPunchTime = sortedPunches.length > 0 ? sortedPunches[sortedPunches.length - 1]._time : 0;

  if (finalEndDate) {
    endMs = Math.max(finalEndDate.getTime(), todayEnd, lastPunchTime);
  } else {
    endMs = Math.max(todayEnd, lastPunchTime);
  }

  if (finalStartDate) {
    startMs = finalStartDate.getTime();
  } else if (sortedPunches.length > 0) {
    startMs = sortedPunches[0]._time;
  } else {
    startMs = Date.now() - (30 * 86400 * 1000);
  }

  const current = new Date(startMs);
  const endLimit = new Date(endMs);
  const allDatesList: string[] = [];
  const d = new Date(current.getFullYear(), current.getMonth(), current.getDate());
  while (d <= endLimit) {
    allDatesList.push(format(d, 'yyyy-MM-dd'));
    d.setDate(d.getDate() + 1);
  }

  // Pre-calculate date metadata once per date to avoid repeated Date parsing inside inner loops
  const dateInfoMap = new Map<string, {
    y: number;
    m: number;
    day: number;
    dayName: string;
    prevDate: string;
    nextDate: string;
  }>();

  allDatesList.forEach(dateStr => {
    const [y, m, day] = dateStr.split('-').map(Number);
    const dObj = new Date(y, m - 1, day);
    const dayName = format(dObj, 'EEEE').toLowerCase();
    const prevDate = format(subMinutes(dObj, 1440), 'yyyy-MM-dd');
    const nextDate = format(addMinutes(dObj, 1440), 'yyyy-MM-dd');
    dateInfoMap.set(dateStr, { y, m, day, dayName, prevDate, nextDate });
  });

  // Pre-compute shift-day timing windows once per (dateStr, shiftId) so 30k+ employee-day checks stay O(1)
  const fallbackDefaultShift = {
    id: 'shift-1',
    name: 'Day Shift',
    startTime: '09:00',
    endTime: '18:00',
    isNightShift: false,
    graceTime: 15
  } as any;

  const shiftWindowCache = new Map<string, {
    expectedStartMs: number;
    expectedEndMs: number;
    shiftDuration: number;
    expectedHoursRounded: number;
    windowStart: number;
    windowEnd: number;
    lateLimitMs: number;
  }>();

  const getShiftDayWindow = (
    dateStr: string,
    dateInfo: { y: number; m: number; day: number },
    shift: any
  ) => {
    const startTimeStr = shift?.startTime || settings.shiftStartTime || '09:00';
    const endTimeStr = shift?.endTime || settings.shiftEndTime || '18:00';
    const isNight = Boolean(shift?.isNightShift);
    const effectiveGraceTime = shift?.graceTime ?? settings.graceTime ?? 15;
    const cacheKey = `${dateStr}|${shift?.id || ''}|${startTimeStr}|${endTimeStr}|${isNight ? 1 : 0}|${effectiveGraceTime}`;
    const cached = shiftWindowCache.get(cacheKey);
    if (cached) return cached;

    const [hStart, mStart] = startTimeStr.split(':').map(Number);
    const [hEnd, mEnd] = endTimeStr.split(':').map(Number);
    const expectedStartMs = new Date(dateInfo.y, dateInfo.m - 1, dateInfo.day, hStart, mStart, 0).getTime();
    let expectedEndMs = new Date(dateInfo.y, dateInfo.m - 1, dateInfo.day, hEnd, mEnd, 0).getTime();
    if (isNight || expectedEndMs < expectedStartMs) {
      expectedEndMs += 24 * 3600000;
    }

    const shiftDuration = Math.trunc((expectedEndMs - expectedStartMs) / 60000) / 60;
    const win = {
      expectedStartMs,
      expectedEndMs,
      shiftDuration,
      expectedHoursRounded: Number(shiftDuration.toFixed(2)),
      windowStart: expectedStartMs - 6 * 3600000,
      windowEnd: expectedEndMs + 6 * 3600000,
      lateLimitMs: expectedStartMs + effectiveGraceTime * 60000
    };
    shiftWindowCache.set(cacheKey, win);
    return win;
  };

  const processed: ProcessedAttendance[] = [];
  const mergeTime = settings.duplicateMergeTime || 5;
  const empRecordsGrouped = new Map<string, ProcessedAttendance[]>();

  employees.forEach(emp => {
    if (emp.status && emp.status.toLowerCase() === 'inactive') return;

    const normId = normalizeEmployeeId(emp.id);
    const empData = punchesByEmpAndDate.get(normId);
    const empWO = (emp.weeklyOff || 'Sunday').trim().toLowerCase();
    const empProcessedList: ProcessedAttendance[] = [];

    allDatesList.forEach(dateStr => {
      const dateInfo = dateInfoMap.get(dateStr)!;
      const isWeeklyOff = empWO.includes(dateInfo.dayName);
      const holidayRecord = holidayMasterMap.get(dateStr);
      const holidayName = holidayRecord?.name;
      const isPublicHoliday = Boolean(holidayRecord);
      const isLockedHoliday = Boolean(
        holidayRecord && (holidayPolicy === 'block_all' || holidayRecord.preventPunches)
      );

      const assignment = assignmentMap.get(`${normId}_${dateStr}`);

      let targetShiftId = '';
      let shiftSource: 'Manual Override' | 'Approved Roster' | 'Imported Roster' | 'Employee Default' | 'Auto Detected' = 'Employee Default';

      if (assignment) {
        targetShiftId = assignment.shiftId;
        if (assignment.source === 'Manual Override' || (assignment as any).isManual) {
          shiftSource = 'Manual Override';
        } else if (assignment.source === 'Approved Roster' || assignment.status === 'Approved') {
          shiftSource = 'Approved Roster';
        } else {
          shiftSource = 'Imported Roster';
        }
      } else if (emp.shiftId) {
        targetShiftId = emp.shiftId;
        shiftSource = 'Employee Default';
      } else {
        shiftSource = 'Auto Detected';
      }

      let shift = shiftMap.get(targetShiftId || '');
      if (!shift && targetShiftId) shift = shiftNameMap.get(targetShiftId.toLowerCase());
      if (!shift && !targetShiftId) {
        shift = settings.shifts?.[0];
      }
      if (!shift) {
        shift = fallbackDefaultShift;
      }

      const {
        expectedStartMs,
        expectedEndMs,
        shiftDuration,
        expectedHoursRounded,
        windowStart,
        windowEnd,
        lateLimitMs
      } = getShiftDayWindow(dateStr, dateInfo, shift);

      const prevList = empData?.get(dateInfo.prevDate);
      const curList = empData?.get(dateStr);
      const nextList = empData?.get(dateInfo.nextDate);

      let rec: ProcessedAttendance;

      if (!prevList && !curList && !nextList) {
        rec = {
          id: `${emp.id}_${dateStr}`,
          employeeId: emp.id,
          date: dateStr,
          firstPunch: null,
          lastPunch: null,
          workingHours: 0,
          overtime: 0,
          lateMinutes: 0,
          earlyMinutes: 0,
          shiftId: shift?.id,
          shiftCode: shift?.id || 'DS',
          shiftName: shift?.name || 'Day Shift',
          shiftSource,
          expectedHours: expectedHoursRounded,
          status: isPublicHoliday ? 'Public Holiday' : (isWeeklyOff ? 'Weekly Off' : 'Absent'),
          remarks: isPublicHoliday ? holidayName : undefined,
          logs: [],
          rawLogs: []
        };
      } else {
        const candidatePunches: typeof sortedPunches = [];
        if (prevList) for (let i = 0; i < prevList.length; i++) candidatePunches.push(prevList[i]);
        if (curList) for (let i = 0; i < curList.length; i++) candidatePunches.push(curList[i]);
        if (nextList) for (let i = 0; i < nextList.length; i++) candidatePunches.push(nextList[i]);

        const rawDayPunches = candidatePunches.filter(p => p._time >= windowStart && p._time < windowEnd);

        const dayPunchesAll = isPublicHoliday
          ? rawDayPunches.filter(p => {
              const pDate = extractPunchDateKey(p.punchDatetime);
              if (pDate !== dateStr) return true;
              return !isNightShiftOvernightOutPunch({
                punchDatetime: p.punchDatetime,
                employeeId: p.employeeId,
                holidayMap: holidayMasterMap,
                allPunches: candidatePunches,
                employees,
                shifts: settings.shifts,
                shiftAssignments,
              });
            })
          : rawDayPunches;

        const hasZktOnHoliday =
          isPublicHoliday && dayPunchesAll.some(p => (p.source || 'ZKTeco') === 'ZKTeco');
        const dayPunches =
          isPublicHoliday && holidayPolicy === 'prevent_overlaps' && hasZktOnHoliday
            ? dayPunchesAll.filter(p => (p.source || 'ZKTeco') === 'ZKTeco')
            : dayPunchesAll;

        if (isPublicHoliday && isLockedHoliday) {
          rec = {
            id: `${emp.id}_${dateStr}`,
            employeeId: emp.id,
            date: dateStr,
            firstPunch: null,
            lastPunch: null,
            workingHours: 0,
            overtime: 0,
            lateMinutes: 0,
            earlyMinutes: 0,
            shiftId: shift?.id,
            shiftCode: shift?.id || 'DS',
            shiftName: shift?.name || 'Day Shift',
            shiftSource,
            expectedHours: expectedHoursRounded,
            status: 'Public Holiday',
            remarks: holidayName,
            logs: [],
            rawLogs: dayPunchesAll.map(p => p.punchDatetime)
          };
        } else if (dayPunches.length > 0) {
          const firstPunchObj = dayPunches[0];
          const lastPunchObj = dayPunches[dayPunches.length - 1];

          // Deduplicate logs within same window based on mergeTime using numeric _time
          const validLogs: string[] = [];
          let lastValidLogTime = 0;
          for (let i = 0; i < dayPunches.length; i++) {
            const p = dayPunches[i];
            if (validLogs.length === 0) {
              validLogs.push(p.punchDatetime);
              lastValidLogTime = p._time;
            } else if ((p._time - lastValidLogTime) / 60000 > mergeTime) {
              validLogs.push(p.punchDatetime);
              lastValidLogTime = p._time;
            } else if (p.punchDatetime === lastPunchObj.punchDatetime) {
              validLogs[validLogs.length - 1] = p.punchDatetime;
              lastValidLogTime = p._time;
            }
          }

          let firstPunchStr: string | null = null;
          let lastPunchStr: string | null = null;
          let firstPunchTimeMs = 0;
          let lastPunchTimeMs = 0;

          if (dayPunches.length === 1) {
            const singlePunch = dayPunches[0];
            const distToStart = Math.abs(singlePunch._time - expectedStartMs);
            const distToEnd = Math.abs(singlePunch._time - expectedEndMs);

            if (distToEnd < distToStart && distToEnd < 360 * 60000) {
              firstPunchStr = null;
              lastPunchStr = singlePunch.punchDatetime;
              lastPunchTimeMs = singlePunch._time;
            } else {
              firstPunchStr = singlePunch.punchDatetime;
              firstPunchTimeMs = singlePunch._time;
              lastPunchStr = null;
            }
          } else {
            firstPunchStr = firstPunchObj.punchDatetime;
            firstPunchTimeMs = firstPunchObj._time;
            lastPunchStr = lastPunchObj.punchDatetime;
            lastPunchTimeMs = lastPunchObj._time;
          }

          let workHours = 0;
          let overtime = 0;
          let lateMinutes = 0;
          let earlyMinutes = 0;
          let status: ProcessedAttendance['status'] = 'Absent';

          const threshold = emp.targetWorkingHours || shiftDuration || settings.overtimeThreshold || 8;
          const isOtEligible = emp.otEligible !== false;

          workHours = (lastPunchObj._time - firstPunchObj._time) / 3600000;

          if (firstPunchStr && firstPunchTimeMs > lateLimitMs && shift?.id !== 'DS' && !isPublicHoliday) {
            lateMinutes = Math.max(0, Math.trunc((firstPunchTimeMs - expectedStartMs) / 60000));
          }

          if (lastPunchStr && lastPunchTimeMs < expectedEndMs && shift?.id !== 'DS' && !isPublicHoliday) {
            earlyMinutes = Math.max(0, Math.trunc((expectedEndMs - lastPunchTimeMs) / 60000));
          }

          const isSameOrSinglePunch = dayPunches.length === 1 || !firstPunchStr || !lastPunchStr || firstPunchObj._time === lastPunchObj._time;

          if (isSameOrSinglePunch) {
            status = isPublicHoliday ? 'Public Holiday' : (isWeeklyOff ? 'Weekly Off' : 'SPF');
          } else if (isPublicHoliday && (workHours < 4 || holidayRecord?.allowWorkedPph === false)) {
            status = 'Public Holiday';
          } else if (isWeeklyOff && !isPublicHoliday && workHours < 4) {
            status = 'Weekly Off';
          } else if (workHours < 1 && !isWeeklyOff && !isPublicHoliday) {
            status = 'SPF';
          } else {
            if (isPublicHoliday) {
              status = 'PPH';
              if (isOtEligible && workHours > threshold) {
                overtime = workHours - threshold;
              }
            } else if (isWeeklyOff) {
              status = 'PWO';
              if (isOtEligible && workHours > threshold) {
                overtime = workHours - threshold;
              }
            } else {
              if (isOtEligible && workHours > threshold) {
                overtime = workHours - threshold;
              }
              status = 'Present';
              if (lateMinutes > 0) status = 'Late';
              if (earlyMinutes > 0 && lateMinutes === 0) status = 'Early';
            }
          }

          rec = {
            id: `${emp.id}_${dateStr}`,
            employeeId: emp.id,
            date: dateStr,
            firstPunch: firstPunchStr,
            lastPunch: lastPunchStr,
            workingHours: Number(workHours.toFixed(2)),
            overtime: Number(overtime.toFixed(2)),
            lateMinutes,
            earlyMinutes,
            shiftId: shift?.id,
            shiftCode: shift?.id || 'DS',
            shiftName: shift?.name || 'Day Shift',
            shiftSource,
            expectedHours: expectedHoursRounded,
            status,
            remarks: isPublicHoliday ? holidayName : undefined,
            logs: validLogs,
            rawLogs: dayPunchesAll.map(p => p.punchDatetime)
          };
        } else {
          rec = {
            id: `${emp.id}_${dateStr}`,
            employeeId: emp.id,
            date: dateStr,
            firstPunch: null,
            lastPunch: null,
            workingHours: 0,
            overtime: 0,
            lateMinutes: 0,
            earlyMinutes: 0,
            shiftId: shift?.id,
            shiftCode: shift?.id || 'DS',
            shiftName: shift?.name || 'Day Shift',
            shiftSource,
            expectedHours: expectedHoursRounded,
            status: isPublicHoliday ? 'Public Holiday' : (isWeeklyOff ? 'Weekly Off' : 'Absent'),
            remarks: isPublicHoliday ? holidayName : undefined,
            logs: [],
            rawLogs: []
          };
        }
      }

      processed.push(rec);
      empProcessedList.push(rec);
    });

    empRecordsGrouped.set(emp.id, empProcessedList);
  });

  // Post-processing: Apply Sandwich Rule for Weekly Offs using cached day names
  const validWorkedStatuses = new Set(['Present', 'Late', 'Early', 'On Time', 'PWO', 'PPH', 'Overtime', 'Public Holiday', 'Holiday']);

  empRecordsGrouped.forEach((empRecords, empId) => {
    const emp = empMap.get(empId);
    const empWO = (emp?.weeklyOff || 'Sunday').trim().toLowerCase();

    // Already in ascending date order from allDatesList!
    for (let idx = 0; idx < empRecords.length; idx++) {
      const rec = empRecords[idx];
      if (rec.status !== 'Weekly Off') continue;

      let prevWorkingDayRec: ProcessedAttendance | undefined;
      let nextWorkingDayRec: ProcessedAttendance | undefined;

      for (let i = idx - 1; i >= 0; i--) {
        const prev = empRecords[i];
        const prevDayName = dateInfoMap.get(prev.date)?.dayName || '';
        const isPrevScheduledWO = empWO.includes(prevDayName) || holidayMasterMap.has(prev.date);
        if (!isPrevScheduledWO) {
          prevWorkingDayRec = prev;
          break;
        }
      }

      for (let i = idx + 1; i < empRecords.length; i++) {
        const next = empRecords[i];
        const nextDayName = dateInfoMap.get(next.date)?.dayName || '';
        const isNextScheduledWO = empWO.includes(nextDayName) || holidayMasterMap.has(next.date);
        if (!isNextScheduledWO) {
          nextWorkingDayRec = next;
          break;
        }
      }

      if (prevWorkingDayRec && nextWorkingDayRec) {
        const isAbsentBefore = !validWorkedStatuses.has(prevWorkingDayRec.status) && prevWorkingDayRec.workingHours < 4;
        const isAbsentAfter = !validWorkedStatuses.has(nextWorkingDayRec.status) && nextWorkingDayRec.workingHours < 4;

        if (isAbsentBefore && isAbsentAfter) {
          rec.status = 'Absent';
        }
      }
    }
  });

  return processed.sort((a, b) => b.date.localeCompare(a.date) || a.employeeId.localeCompare(b.employeeId));
}
