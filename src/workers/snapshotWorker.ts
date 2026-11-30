// Client-side Background Worker helper for non-blocking deduplication & heavy data processing
self.onmessage = function (e) {
  const { type, payload } = e.data || {};
  if (type === 'DEDUPLICATE_PUNCHES') {
    const { incoming, existing } = payload || {};
    const existingSet = new Set(existing || []);
    const unique: any[] = [];
    let duplicatesCount = 0;

    for (const p of (incoming || [])) {
      const key = `${p.sn || p.deviceId || ''}|${p.user_id || p.employeeNo || p.employeeId || ''}|${p.timestamp || p.punchDatetime || ''}`;
      if (existingSet.has(key)) {
        duplicatesCount++;
      } else {
        existingSet.add(key);
        unique.push(p);
      }
    }

    self.postMessage({ type: 'DEDUPLICATE_RESULT', unique, duplicatesCount });
  } else if (type === 'COMPUTE_DIGEST') {
    const list = payload || [];
    let hash = 2166136261;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const sig = `${p.id || ''}|${p.employeeId || ''}|${p.punchDatetime || ''}`;
      for (let j = 0; j < sig.length; j++) {
        hash ^= sig.charCodeAt(j);
        hash = Math.imul(hash, 16777619);
      }
    }
    self.postMessage({ type: 'DIGEST_RESULT', digest: `${list.length}:${(hash >>> 0).toString(16)}` });
  }
};
