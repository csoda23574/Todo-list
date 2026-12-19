/**
 * sync.js — Firestore 실시간 동기화
 *
 * Firestore 경로:
 *   users/{uid}/todos     (컬렉션 — todo 개별 문서)
 *   users/{uid}/categories (컬렉션 — 카테고리 개별 문서)
 *   users/{uid}/settings/main (단일 문서 — bgImage 제외)
 *
 * 충돌 해결: updatedAt 타임스탬프 기반 Last-Write-Wins
 * bgImage(IDB), 초기화 타임스탬프(localStorage)는 동기화 제외
 */

import { db } from './firebase.js';
import { state } from './state.js';
import { emit } from './bus.js';

/* ────────────────── Firestore 경로 헬퍼 ──────────────────────────────── */

const userRef   = () => db.collection('users').doc(state.uid);
const todosRef  = () => userRef().collection('todos');
const catsRef   = () => userRef().collection('categories');
const settingsRef = () => userRef().collection('settings').doc('main');

/* ────────────────── 내부 플래그 (자기 변경 무시용) ──────────────────── */

// 로컬에서 변경 중일 때 onSnapshot 콜백이 중복 렌더를 하지 않도록 방지
// 여러 save* 함수가 동시에 실행될 수 있으므로 boolean 대신 카운터 사용
let _pendingWriteCount = 0;
const _localWritePending = () => _pendingWriteCount > 0;
export function setLocalWritePending(v) {
    if (v) {
        _pendingWriteCount++;
    } else {
        _pendingWriteCount = Math.max(0, _pendingWriteCount - 1);
    }
}

/* ────────────────── Todos 동기화 ─────────────────────────────────────── */

/**
 * 서버와 마지막으로 일치한 todo 시그니처 (id → 내용 해시).
 * null이면 아직 서버와 한 번도 동기화되지 않은 상태 → 일괄 push 금지.
 * (오래된 로컬 데이터가 서버의 최신 데이터를 덮어쓰는 것을 방지)
 */
let _synced = null;
const _sig = v => JSON.stringify(v, (k, val) => {
    if (k === 'updatedAt') return undefined;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
        return Object.fromEntries(Object.keys(val).sort().map(key => [key, val[key]]));
    }
    return val;
});

export function markSynced(todos) {
    _synced = new Map(todos.map(t => [t.id, _sig(t)]));
}

/** 서버와 다른(변경된) todo만 반환. 동기화 전이면 빈 배열. */
export function getUnsyncedTodos(todos) {
    if (!_synced) return [];
    return todos.filter(t => _synced.get(t.id) !== _sig(t));
}

function _noteSynced(todo) {
    if (_synced) _synced.set(todo.id, _sig(todo));
}

/**
 * 단일 todo를 Firestore에 upsert합니다.
 */
export async function pushTodo(todo) {
    if (!state.isSignedIn) return;
    try {
        await todosRef().doc(todo.id).set({
            ...todo,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        });
        _noteSynced(todo);
    } catch (err) {
        console.error('[Sync] todo push 실패:', err);
    }
}

/**
 * 단일 todo를 Firestore에서 삭제합니다.
 */
export async function deleteTodoRemote(id) {
    if (!state.isSignedIn) return;
    try {
        await todosRef().doc(id).delete();
    } catch (err) {
        console.error('[Sync] todo delete 실패:', err);
    }
}

/**
 * 전체 todos를 Firestore에 일괄 업로드합니다.
 * (로그인 직후 로컬 → 서버 초기 동기화용)
 */
export async function pushAllTodos(todos) {
    if (!state.isSignedIn || !todos.length) return;
    const batch = db.batch();
    const ts = firebase.firestore.FieldValue.serverTimestamp();
    todos.forEach(t => {
        batch.set(todosRef().doc(t.id), { ...t, updatedAt: ts });
    });
    await batch.commit();
}

/* ────────────────── Categories 동기화 ──────────────────────────────── */

export async function pushCategories(categories, currentCategoryId) {
    if (!state.isSignedIn) return;
    try {
        const batch = db.batch();
        const ts = firebase.firestore.FieldValue.serverTimestamp();

        // 기존 카테고리 전부 교체 (단순 전략 — 카테고리는 소량)
        const snap = await catsRef().get();
        snap.forEach(doc => batch.delete(doc.ref));
        categories.forEach((c, i) => {
            batch.set(catsRef().doc(c.id), { ...c, order: i, updatedAt: ts });
        });
        // 현재 선택 카테고리도 settings/main에 저장
        batch.set(settingsRef(), { currentCategoryId, updatedAt: ts }, { merge: true });

        await batch.commit();
    } catch (err) {
        console.error('[Sync] categories push 실패:', err);
    }
}

/* ────────────────── Settings 동기화 ─────────────────────────────────── */

export async function pushSettings(settings) {
    if (!state.isSignedIn) return;
    try {
        // bgImage는 대용량이므로 동기화 제외
        const { bgImage, bgFileName, ...syncable } = settings;
        await settingsRef().set({
            ...syncable,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
    } catch (err) {
        console.error('[Sync] settings push 실패:', err);
    }
}

/* ────────────────── 실시간 리스너 ───────────────────────────────────── */

let _unsubTodos    = null;
let _unsubCats     = null;
let _unsubSettings = null;

function _sameTodo(a, b) {
    return a.id === b.id
        && a.text === b.text
        && a.note === b.note
        && a.priority === b.priority
        && a.done === b.done
        && (a.completedAt ?? null) === (b.completedAt ?? null)
        && (a.createdAt ?? null) === (b.createdAt ?? null)
        && (a.categoryId ?? 'default') === (b.categoryId ?? 'default')
        && JSON.stringify(a.recurrence ?? null) === JSON.stringify(b.recurrence ?? null)
        && JSON.stringify(a.checklist ?? null) === JSON.stringify(b.checklist ?? null)
        && JSON.stringify(a.externalCompletion ?? null) === JSON.stringify(b.externalCompletion ?? null)
        && (a.nextDue ?? null) === (b.nextDue ?? null);
}

function _sameTodos(nextTodos, prevTodos) {
    if (nextTodos.length !== prevTodos.length) return false;
    for (let i = 0; i < nextTodos.length; i++) {
        if (!_sameTodo(nextTodos[i], prevTodos[i])) return false;
    }
    return true;
}

function _sameCategories(nextCats, prevCats) {
    if (nextCats.length !== prevCats.length) return false;
    for (let i = 0; i < nextCats.length; i++) {
        if (nextCats[i].id !== prevCats[i].id) return false;
        if (nextCats[i].name !== prevCats[i].name) return false;
        if ((nextCats[i].order ?? i) !== (prevCats[i].order ?? i)) return false;
    }
    return true;
}

export function getSettingsChangeFlags(prevSettings, nextSettings) {
    return {
        bgChanged: prevSettings.bgOpacity !== nextSettings.bgOpacity
            || prevSettings.bgBlur !== nextSettings.bgBlur,
        titleChanged: prevSettings.appTitle !== nextSettings.appTitle,
        resetChanged: prevSettings.resetEnabled !== nextSettings.resetEnabled
            || prevSettings.resetTime !== nextSettings.resetTime
            || prevSettings.resetRepeat !== nextSettings.resetRepeat
            || prevSettings.nextGlobalResetAt !== nextSettings.nextGlobalResetAt
            || prevSettings.resetCalendarDate !== nextSettings.resetCalendarDate,
        todosChanged: prevSettings.showNextResetTime !== nextSettings.showNextResetTime,
    };
}

/**
 * Firestore onSnapshot 리스너를 시작합니다.
 * 로그인 성공 후 1회 호출. 로그아웃 시 stopListeners()로 해제.
 */
export function startListeners() {
    stopListeners(); // 혹시 이전 리스너가 남아있으면 정리

    // ── Todos 리스너 ──
    _unsubTodos = todosRef().onSnapshot(snap => {
        if (_localWritePending()) return; // 자기 변경 무시

        const remoteTodos = snap.docs.map(doc => {
            const data = doc.data();
            // Firestore Timestamp → ISO string 변환
            return {
                ...data,
                id: doc.id,
                createdAt: data.createdAt?.toDate?.()?.toISOString?.() ?? data.createdAt,
                updatedAt: data.updatedAt?.toDate?.()?.toISOString?.() ?? data.updatedAt,
            };
        });

        // updatedAt 기반으로 최신 항목만 적용 (충돌 해결)
        const localMap = new Map(state.todos.map(t => [t.id, t]));
        remoteTodos.forEach(remote => {
            const local = localMap.get(remote.id);
            if (!local) {
                localMap.set(remote.id, remote);
                return;
            }
            const remoteTs = new Date(remote.updatedAt || 0).getTime();
            const localTs  = new Date(local.updatedAt  || 0).getTime();
            if (remoteTs >= localTs) localMap.set(remote.id, remote);
        });

        // 원격에서 삭제된 항목 제거
        const remoteIds = new Set(remoteTodos.map(t => t.id));
        for (const [id] of localMap) {
            if (!remoteIds.has(id)) localMap.delete(id);
        }

        const mergedTodos = [...localMap.values()].sort((a, b) =>
            (a.order ?? 0) - (b.order ?? 0)
        );
        if (_sameTodos(mergedTodos, state.todos)) {
            state.todos = mergedTodos; // 서버 타임스탬프 조용히 동기화
            markSynced(remoteTodos);
            return;
        }
        state.todos = mergedTodos;
        markSynced(remoteTodos);
        emit('todos:changed');
        emit('reset:reschedule'); // nextDue 변경 시 타이머 재예약
    }, err => console.error('[Sync] todos 리스너 오류:', err));

    // ── Categories 리스너 ──
    _unsubCats = catsRef().onSnapshot(snap => {
        if (_localWritePending()) return;
        if (snap.empty) return;

        const cats = snap.docs
            .map(doc => ({ id: doc.id, ...doc.data() }))
            .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
        if (cats.length) {
            const prevCats = state.categories;
            const prevCurrent = state.currentCategoryId;

            state.categories = cats;
            if (!state.categories.find(c => c.id === state.currentCategoryId)) {
                state.currentCategoryId = state.categories[0].id;
            }
            if (_sameCategories(state.categories, prevCats) && prevCurrent === state.currentCategoryId) return;
            emit('categories:changed');
        }
    }, err => console.error('[Sync] categories 리스너 오류:', err));

    // ── Settings 리스너 ──
    _unsubSettings = settingsRef().onSnapshot(snap => {
        if (_localWritePending()) return;
        if (!snap.exists) return;

        const data = snap.data();
        const { updatedAt, currentCategoryId, ...remoteSettings } = data;

        const prevSettings = state.settings;

        state.settings = { ...state.settings, ...remoteSettings };
        // currentCategoryId는 앱 시작 시 적용하지 않음 (항상 첫 번째 카테고리로 시작)

        const {
            bgChanged,
            titleChanged,
            resetChanged,
            todosChanged,
        } = getSettingsChangeFlags(prevSettings, state.settings);

        if (bgChanged) emit('bg:changed');
        if (titleChanged) emit('title:changed');
        if (resetChanged) { emit('reset:reschedule'); emit('todos:changed'); }
        if (todosChanged) emit('todos:changed');
    }, err => console.error('[Sync] settings 리스너 오류:', err));
}

/**
 * 모든 Firestore 리스너를 해제합니다.
 */
export function stopListeners() {
    _unsubTodos?.();
    _unsubCats?.();
    _unsubSettings?.();
    _unsubTodos = _unsubCats = _unsubSettings = null;
}

/* ────────────────── 초기 데이터 병합 전략 ───────────────────────────── */

/**
 * 로그인 직후 서버 데이터를 가져와 로컬과 병합합니다.
 * - 서버에 데이터가 있으면 → 서버를 우선하되, 로컬에만 있는 새 항목은 push
 * - 서버가 비어있고 로컬에 데이터가 있으면 → 로컬을 서버로 업로드
 */
export async function initialMerge() {
    // 앱 시작 직후 Firestore WebSocket 연결이 확립되기 전에 .get()이 호출되면
    // 오프라인으로 간주되어 스테일 캐시를 반환할 수 있음.
    // source:'server'를 우선 시도해 반드시 서버 최신값을 가져오고, 오프라인일 때만 캐시로 폴백.
    const getFromServer = ref =>
        ref.get({ source: 'server' }).catch(() => ref.get());

    try {
        const snap = await getFromServer(todosRef());
        if (snap.empty && state.todos.length > 0) {
            // 신규 계정 — 로컬 데이터를 서버로 업로드
            await pushAllTodos(state.todos);
            markSynced(state.todos);
        } else if (snap.empty) {
            markSynced([]);
        } else if (!snap.empty) {
            // 기존 계정 — 서버 데이터로 덮어쓰기 (가장 최근 기기 우선)
            const remoteTodos = snap.docs.map(doc => {
                const data = doc.data();
                return {
                    ...data,
                    id: doc.id,
                    createdAt: data.createdAt?.toDate?.()?.toISOString?.() ?? data.createdAt,
                    updatedAt: data.updatedAt?.toDate?.()?.toISOString?.() ?? data.updatedAt,
                };
            }).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
            if (!_sameTodos(remoteTodos, state.todos)) {
                state.todos = remoteTodos;
                emit('todos:changed');
            }
            markSynced(remoteTodos);
        }

        // Categories 초기 로드
        const catSnap = await getFromServer(catsRef());
        if (!catSnap.empty) {
            const cats = catSnap.docs
                .map(doc => ({ id: doc.id, ...doc.data() }))
                .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
            if (cats.length) {
                const prevCats = state.categories;
                const prevCurrent = state.currentCategoryId;
                state.categories = cats;
                // 항상 첫 번째(가장 왼쪽) 카테고리로 시작
                state.currentCategoryId = state.categories[0].id;
                if (!_sameCategories(state.categories, prevCats) || state.currentCategoryId !== prevCurrent) {
                    emit('categories:changed');
                }
            }
        } else if (state.categories.length) {
            await pushCategories(state.categories, state.currentCategoryId);
        }

        // 유령 데이터 (삭제된 카테고리에 속한 할 일) 자동 청소
        const validCategoryIds = new Set(state.categories.map(c => c.id));
        const ghosts = state.todos.filter(t => !validCategoryIds.has(t.categoryId || 'default'));
        if (ghosts.length > 0) {
            console.log('[Sync] 유령 할 일 자동 청소:', ghosts.length);
            const batch = db.batch();
            ghosts.forEach(t => batch.delete(todosRef().doc(t.id)));
            await batch.commit();
            
            // 로컬 상태에서도 즉시 제거
            state.todos = state.todos.filter(t => validCategoryIds.has(t.categoryId || 'default'));
            emit('todos:changed');
        }

        // Settings 초기 로드
        const setSnap = await getFromServer(settingsRef());
        if (setSnap.exists) {
            const { updatedAt, currentCategoryId, ...remoteSettings } = setSnap.data();
            const prevSettings = { ...state.settings };
            state.settings = { ...state.settings, ...remoteSettings };
            // currentCategoryId는 앱 시작 시 적용하지 않음 (항상 첫 번째 카테고리로 시작)
            const { bgChanged, titleChanged, resetChanged, todosChanged } = getSettingsChangeFlags(prevSettings, state.settings);
            // title은 로그인 직후 항상 DOM에 적용 (로컬과 같아도 최신값 보장)
            emit('title:changed');
            if (bgChanged) emit('bg:changed');
            if (resetChanged) { emit('reset:reschedule'); emit('todos:changed'); }
            if (todosChanged) emit('todos:changed');
        } else {
            await pushSettings(state.settings);
        }
    } catch (err) {
        console.error('[Sync] initialMerge 오류:', err);
    }
}
