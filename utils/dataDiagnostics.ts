import type { Classroom, LessonGroup, SchoolHours, Subject, Teacher, TimetableData } from '../types';
import { SchoolLevel } from '../types';

export const normalizeLabel = (value: string): string =>
  value.trim().replace(/\s+/g, ' ').toLocaleLowerCase('tr-TR');

export interface ClassroomLessonEntry {
  key: string;
  kind: 'subject' | 'group';
  name: string;
  weeklyHours: number;
  subject?: Subject;
  group?: LessonGroup;
}

export interface ClassroomSummary {
  classroom: Classroom;
  capacity: number;
  demand: number;
  difference: number;
  lessons: ClassroomLessonEntry[];
}

export interface DuplicateClassSubject {
  classroomId: string;
  classroomName: string;
  normalizedSubjectName: string;
  subjectName: string;
  subjectIds: string[];
  totalHours: number;
}

export interface TeacherCapacitySummary {
  teacher: Teacher;
  definiteDemand: number;
  availableHours: number;
  capacity: number;
  shortage: number;
}

const teacherCanTeachClass = (teacher: Teacher, classroom: Classroom): boolean =>
  classroom.level === SchoolLevel.Middle
    ? teacher.canTeachMiddleSchool
    : teacher.canTeachHighSchool;

const configuredTeacherAvailability = (
  teacher: Teacher,
  schoolHours: SchoolHours,
): number => {
  const dailyLimits = Array.from({ length: 5 }, (_, dayIndex) => {
    const limits: number[] = [];
    if (teacher.canTeachMiddleSchool) limits.push(schoolHours[SchoolLevel.Middle]?.[dayIndex] ?? 0);
    if (teacher.canTeachHighSchool) limits.push(schoolHours[SchoolLevel.High]?.[dayIndex] ?? 0);
    return limits.length > 0 ? Math.max(...limits) : 0;
  });
  return dailyLimits.reduce((total, dayLimit, dayIndex) => {
    const row = teacher.availability?.[dayIndex] ?? [];
    let available = 0;
    for (let hourIndex = 0; hourIndex < dayLimit; hourIndex += 1) {
      if (row[hourIndex] === true) available += 1;
    }
    return total + available;
  }, 0);
};

export const buildTeacherCapacitySummaries = (
  data: TimetableData,
  schoolHours: SchoolHours,
): TeacherCapacitySummary[] => {
  const demandByTeacher = new Map(data.teachers.map(teacher => [teacher.id, 0]));

  data.subjects.forEach(subject => {
    const normalizedSubject = normalizeLabel(subject.name);
    subject.assignedClassIds.forEach(classroomId => {
      const classroom = data.classrooms.find(item => item.id === classroomId);
      if (!classroom) return;
      const requiredCount = Math.max(1, subject.requiredTeacherCount ?? 1);
      const validPinned = (subject.pinnedTeacherByClassroom?.[classroomId] ?? [])
        .filter(teacherId => demandByTeacher.has(teacherId));
      const candidates = validPinned.length > 0
        ? validPinned
        : data.teachers
          .filter(teacher => teacherCanTeachClass(teacher, classroom))
          .filter(teacher => teacher.branches.some(branch => normalizeLabel(branch) === normalizedSubject))
          .map(teacher => teacher.id);

      // Only count hours that this teacher must receive in every valid solution.
      // When there are more candidates than required teachers, the solver can choose.
      const mandatoryTeachers = candidates.length <= requiredCount ? candidates : [];
      mandatoryTeachers.forEach(teacherId => {
        demandByTeacher.set(teacherId, (demandByTeacher.get(teacherId) ?? 0) + subject.weeklyHours);
      });
    });
  });

  return data.teachers.map(teacher => {
    const availableHours = configuredTeacherAvailability(teacher, schoolHours);
    const capacity = typeof teacher.maxWeeklyHours === 'number'
      ? Math.min(availableHours, teacher.maxWeeklyHours)
      : availableHours;
    const definiteDemand = demandByTeacher.get(teacher.id) ?? 0;
    return {
      teacher,
      definiteDemand,
      availableHours,
      capacity,
      shortage: Math.max(0, definiteDemand - capacity),
    };
  });
};

export interface DayCapacityShortage {
  dayIndex: number;
  /** Sınıfların o gün EN AZ dolu olmak zorunda olduğu ders saati. */
  demand: number;
  /** O gün müsait öğretmenlerin en fazla verebileceği ders saati. */
  supply: number;
  /** Dersi olduğu halde o gün hiç müsait olmayan öğretmenler. */
  absentTeachers: string[];
  /** Dersi olan ve o gün en az bir saat müsait öğretmen sayısı. */
  presentTeachers: number;
}

/**
 * Gün bazında kapasite. Haftalık toplamlar tutsa bile tek bir gün imkânsız olabilir:
 * gerçek bir okulda (Eylül 2026) 4 sınıf 35/35 doluydu, yani Pazartesi 28 ders saati
 * dolmak zorundaydı; ama 7 öğretmenin 3'ü Pazartesi hiç gelmiyordu ve kalanlar en
 * fazla 20 saat verebiliyordu. Kontrol bunu göremedi, teşhis de "sabitlenen
 * öğretmen" diye yanlış yeri gösterdi.
 *
 * Yalnızca KESİN imkânsızlığı bildirir (gerekli koşul): talep alt sınır, arz üst sınırdır.
 * Birleştirilmiş ders grupları varken bir öğretmen aynı saatte birden çok sınıfı
 * karşılayabildiği için hesap geçersiz olur; o durumda kontrol yapılmaz.
 */
export const buildDayCapacityShortages = (
  data: TimetableData,
  schoolHours: SchoolHours,
): DayCapacityShortage[] => {
  if ((data.lessonGroups ?? []).length > 0) return [];

  const possibleHours = new Map(data.teachers.map(teacher => [teacher.id, 0]));
  data.subjects.forEach(subject => {
    const normalizedSubject = normalizeLabel(subject.name);
    subject.assignedClassIds.forEach(classroomId => {
      const classroom = data.classrooms.find(item => item.id === classroomId);
      if (!classroom) return;
      const validPinned = (subject.pinnedTeacherByClassroom?.[classroomId] ?? [])
        .filter(teacherId => possibleHours.has(teacherId));
      const candidates = validPinned.length > 0
        ? validPinned
        : data.teachers
          .filter(teacher => teacherCanTeachClass(teacher, classroom))
          .filter(teacher => teacher.branches.length === 0
            || teacher.branches.some(branch => normalizeLabel(branch) === normalizedSubject))
          .map(teacher => teacher.id);
      candidates.forEach(teacherId => {
        possibleHours.set(teacherId, (possibleHours.get(teacherId) ?? 0) + subject.weeklyHours);
      });
    });
  });

  const classDemand = buildClassroomSummaries(data, schoolHours);
  const shortages: DayCapacityShortage[] = [];
  for (let dayIndex = 0; dayIndex < 5; dayIndex += 1) {
    let demand = 0;
    classDemand.forEach(({ classroom, demand: weekly, capacity }) => {
      const today = schoolHours[classroom.level]?.[dayIndex] ?? 0;
      // Diğer günlere en fazla (kapasite - bugün) saat sığar; gerisi bugüne kalmak zorunda.
      demand += Math.max(0, Math.min(today, weekly - (capacity - today)));
    });

    let supply = 0;
    const absentTeachers: string[] = [];
    let presentTeachers = 0;
    data.teachers.forEach(teacher => {
      const limits: number[] = [];
      if (teacher.canTeachMiddleSchool) limits.push(schoolHours[SchoolLevel.Middle]?.[dayIndex] ?? 0);
      if (teacher.canTeachHighSchool) limits.push(schoolHours[SchoolLevel.High]?.[dayIndex] ?? 0);
      const dayLimit = limits.length > 0 ? Math.max(...limits) : 0;
      const row = teacher.availability?.[dayIndex] ?? [];
      let available = 0;
      for (let hourIndex = 0; hourIndex < dayLimit; hourIndex += 1) {
        if (row[hourIndex] === true) available += 1;
      }
      const possible = possibleHours.get(teacher.id) ?? 0;
      const weeklyCap = typeof teacher.maxWeeklyHours === 'number' ? Math.min(possible, teacher.maxWeeklyHours) : possible;
      supply += Math.min(available, weeklyCap);
      if (available === 0 && possible > 0) absentTeachers.push(teacher.name);
      if (available > 0 && possible > 0) presentTeachers += 1;
    });

    if (demand > supply) shortages.push({ dayIndex, demand, supply, absentTeachers, presentTeachers });
  }
  return shortages;
};

export interface HourCapacityShortage {
  dayIndex: number;
  /** Öğretmenin yetmediği ders saatleri (0 tabanlı). */
  hours: number[];
  /** O saatte dolu olmak zorunda olan sınıf sayısı (ilk sorunlu saat için). */
  demand: number;
  /** O saatte aynı anda ders verilebilecek en fazla sınıf sayısı. */
  supply: number;
}

/**
 * Günün toplamı tutsa da tek bir SAAT imkânsız olabilir: haftası tam dolu bir sınıfta
 * boş saat kalamaz, o yüzden her saatte her dolu sınıfa ayrı bir öğretmen gerekir
 * (ikili eşleştirme). Yalnız kesin imkânsızlığı bildirir.
 * server/diagnose.py içindeki saat_kapasitesi_acigi ile aynı hesaptır.
 */
export const buildHourCapacityShortages = (
  data: TimetableData,
  schoolHours: SchoolHours,
): HourCapacityShortage[] => {
  if ((data.lessonGroups ?? []).length > 0) return [];
  const teacherIds = new Set(data.teachers.map(teacher => teacher.id));
  const candidates = new Map<string, Set<string>>(data.classrooms.map(classroom => [classroom.id, new Set<string>()]));
  data.subjects.forEach(subject => {
    if (subject.weeklyHours <= 0) return;
    const normalizedSubject = normalizeLabel(subject.name);
    subject.assignedClassIds.forEach(classroomId => {
      const classroom = data.classrooms.find(item => item.id === classroomId);
      const target = candidates.get(classroomId);
      if (!classroom || !target) return;
      const validPinned = (subject.pinnedTeacherByClassroom?.[classroomId] ?? []).filter(id => teacherIds.has(id));
      if (validPinned.length > 0) {
        validPinned.forEach(id => target.add(id));
        return;
      }
      data.teachers.forEach(teacher => {
        if (!teacherCanTeachClass(teacher, classroom)) return;
        if (teacher.branches.length > 0 && !teacher.branches.some(branch => normalizeLabel(branch) === normalizedSubject)) return;
        target.add(teacher.id);
      });
    });
  });

  const fullClasses = buildClassroomSummaries(data, schoolHours)
    .filter(({ demand, capacity }) => demand > 0 && demand >= capacity)
    .map(({ classroom }) => classroom);
  const shortages: HourCapacityShortage[] = [];
  for (let dayIndex = 0; dayIndex < 5; dayIndex += 1) {
    const hours: number[] = [];
    let demand = 0;
    let supply = 0;
    for (let hourIndex = 0; hourIndex < 24; hourIndex += 1) {
      const classes = fullClasses.filter(classroom => hourIndex < (schoolHours[classroom.level]?.[dayIndex] ?? 0));
      if (classes.length === 0) break;
      const available = new Set(
        data.teachers.filter(teacher => teacher.availability?.[dayIndex]?.[hourIndex] === true).map(teacher => teacher.id),
      );
      const match = new Map<string, string>();
      const place = (classroomId: string, seen: Set<string>): boolean => {
        for (const teacherId of candidates.get(classroomId) ?? []) {
          if (!available.has(teacherId) || seen.has(teacherId)) continue;
          seen.add(teacherId);
          const current = match.get(teacherId);
          if (current === undefined || place(current, seen)) {
            match.set(teacherId, classroomId);
            return true;
          }
        }
        return false;
      };
      const placed = classes.filter(classroom => place(classroom.id, new Set())).length;
      if (placed < classes.length) {
        if (hours.length === 0) {
          demand = classes.length;
          supply = placed;
        }
        hours.push(hourIndex);
      }
    }
    if (hours.length > 0) shortages.push({ dayIndex, hours, demand, supply });
  }
  return shortages;
};

export const buildClassroomSummaries = (data: TimetableData, schoolHours: SchoolHours): ClassroomSummary[] =>
  data.classrooms.map(classroom => {
    const subjectLessons: ClassroomLessonEntry[] = data.subjects
      .filter(subject => subject.assignedClassIds.includes(classroom.id))
      .map(subject => ({
        key: `subject:${subject.id}`,
        kind: 'subject' as const,
        name: subject.name,
        weeklyHours: subject.weeklyHours,
        subject,
      }));
    const groupLessons: ClassroomLessonEntry[] = data.lessonGroups
      .filter(group => group.classroomIds.includes(classroom.id))
      .map(group => ({
        key: `group:${group.id}`,
        kind: 'group' as const,
        name: group.name,
        weeklyHours: group.weeklyHours,
        group,
      }));
    const lessons = [...subjectLessons, ...groupLessons].sort((a, b) => a.name.localeCompare(b.name, 'tr'));
    const demand = lessons.reduce((sum, lesson) => sum + lesson.weeklyHours, 0);
    const capacity = (schoolHours[classroom.level] || []).reduce((sum, hours) => sum + hours, 0);
    return { classroom, capacity, demand, difference: demand - capacity, lessons };
  });

export const findDuplicateClassSubjects = (data: TimetableData): DuplicateClassSubject[] => {
  const groups = new Map<string, { classroomId: string; normalizedName: string; subjects: Subject[] }>();
  data.subjects.forEach(subject => {
    const normalizedName = normalizeLabel(subject.name);
    subject.assignedClassIds.forEach(classroomId => {
      const key = `${classroomId}::${normalizedName}`;
      const current = groups.get(key) || { classroomId, normalizedName, subjects: [] };
      current.subjects.push(subject);
      groups.set(key, current);
    });
  });

  return Array.from(groups.values())
    .filter(group => group.subjects.length > 1)
    .map(group => ({
      classroomId: group.classroomId,
      classroomName: data.classrooms.find(classroom => classroom.id === group.classroomId)?.name || group.classroomId,
      normalizedSubjectName: group.normalizedName,
      subjectName: group.subjects[0].name,
      subjectIds: group.subjects.map(subject => subject.id),
      totalHours: group.subjects.reduce((sum, subject) => sum + subject.weeklyHours, 0),
    }));
};
