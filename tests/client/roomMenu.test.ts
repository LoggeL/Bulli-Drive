// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { state } from '../../src/client/state.js';
import {
    applyMenuMode, initRoomMenu, partyRulesActive, preferredRoomKind, requestRoom, setCurrentRoom
} from '../../src/client/ui/roomMenu.js';

// Party or Free Roam on the client (src/client/ui/roomMenu.ts,
// docs/phase-1b-design.md 9): the remembered mode, the menu's choice that
// moves the connection before the car spawns, and the room chip with its
// menu, the switch lock and the page classes that hide the Party HUD. The
// markup is index.html's own. Room isolation and switching on the server:
// tests/server/lobby.test.ts and the bot test 'room switch'.

const INDEX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../index.html');
const sent: Array<{ type: string; kind?: string; mapId?: string; fresh?: boolean }> = [];

const option = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
const text = (id: string) => document.getElementById(id)!.textContent;

describe('the game mode', () => {
    beforeAll(() => {
        // The switch lock runs on performance.now and timers
        vi.useFakeTimers();
        document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(readFileSync(INDEX, 'utf8'))![1]
            .replace(/<script[\s\S]*?<\/script>/g, '');
        state.ws = { readyState: WebSocket.OPEN, send: (data: string) => sent.push(JSON.parse(data)) } as unknown as WebSocket;
        initRoomMenu();
    });

    beforeEach(() => {
        sent.length = 0;
        localStorage.clear();
    });

    afterAll(() => vi.useRealTimers());

    it('remembers the last mode, the open world by default', () => {
        expect(preferredRoomKind()).toBe('freeroam');
        localStorage.setItem('bulli-room-kind', 'party');
        expect(preferredRoomKind()).toBe('party');
        localStorage.setItem('bulli-room-kind', 'deathmatch');
        expect(preferredRoomKind()).toBe('freeroam');
        const blocked = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('SecurityError'); });
        expect(preferredRoomKind()).toBe('freeroam');
        blocked.mockRestore();
    });

    it('moves to the mode chosen in the menu before the car spawns', () => {
        // The server put the connection into the Party; DRIVE moves it
        // (main.ts sends 'ready' right after this)
        setCurrentRoom({ id: 'party-1', kind: 'party', index: 1, mapId: 'bulli-bay' });
        vi.advanceTimersByTime(2000);
        applyMenuMode('freeroam');
        expect(sent).toEqual([{ type: 'joinRoom', kind: 'freeroam' }]);
        expect(preferredRoomKind()).toBe('freeroam');
        // Already in the chosen mode: nothing to send
        setCurrentRoom({ id: 'freeroam-1', kind: 'freeroam', index: 1, mapId: 'bulli-bay' });
        sent.length = 0;
        vi.advanceTimersByTime(2000);
        applyMenuMode('freeroam');
        expect(sent).toEqual([]);
    });

    it('switches map and mode together from the menu and in-game map panel', () => {
        setCurrentRoom({ id: 'party-1', kind: 'party', index: 1, mapId: 'bulli-bay' });
        vi.advanceTimersByTime(2000);
        applyMenuMode('freeroam', 'logge-forge');
        expect(sent).toEqual([{ type: 'joinRoom', kind: 'freeroam', mapId: 'logge-forge' }]);
        setCurrentRoom({ id: 'logge-forge:freeroam-1', kind: 'freeroam', index: 1, mapId: 'logge-forge' });
        expect(text('room-chip-index')).toBe('FORGE · R1');
        sent.length = 0;
        vi.advanceTimersByTime(2000);
        option('#room-chip').click();
        expect(option('.room-map-option[data-map="logge-forge"]').disabled).toBe(true);
        expect(option('.room-map-option[data-map="alpen-pass"]').disabled).toBe(false);
        option('.room-map-option[data-map="alpen-pass"]').click();
        expect(sent).toEqual([{ type: 'joinRoom', kind: 'freeroam', mapId: 'alpen-pass' }]);
        setCurrentRoom({ id: 'alpen-pass:freeroam-1', kind: 'freeroam', index: 1, mapId: 'alpen-pass' });
        expect(text('room-chip-index')).toBe('ALPEN · R1');
        vi.advanceTimersByTime(2000);
    });

    it('shows the room on the chip and hides the Party HUD in Free Roam', () => {
        setCurrentRoom({ id: 'freeroam-2', kind: 'freeroam', index: 2, mapId: 'bulli-bay' });
        expect(document.body.classList.contains('room-freeroam')).toBe(true);
        expect(document.body.classList.contains('room-party')).toBe(false);
        expect(text('room-chip-mode')).toBe('FREE ROAM');
        expect(text('room-chip-index')).toBe('ROOM 2');
        setCurrentRoom({ id: 'party-1', kind: 'party', index: 1, mapId: 'bulli-bay' });
        expect(document.body.classList.contains('room-party')).toBe(true);
        expect(text('room-chip-mode')).toBe('PARTY');
    });

    it('keeps a time trial played last while Race stays picked in the menu', () => {
        localStorage.setItem('bulli-room-kind', 'timetrial');
        setCurrentRoom({ id: 'timetrial-3', kind: 'timetrial', index: 3, mapId: 'bulli-bay' });
        vi.advanceTimersByTime(2000);
        applyMenuMode('race');
        expect(sent).toEqual([]);
        expect(preferredRoomKind()).toBe('timetrial');
        // From the Party, Race goes to a race
        setCurrentRoom({ id: 'party-1', kind: 'party', index: 1, mapId: 'bulli-bay' });
        vi.advanceTimersByTime(2000);
        applyMenuMode('race');
        expect(sent).toEqual([{ type: 'joinRoom', kind: 'race' }]);
        setCurrentRoom({ id: 'race-1', kind: 'race', index: 1, mapId: 'bulli-bay' });
        vi.advanceTimersByTime(2000);
    });

    it('shows the race HUD classes in races and time trials, without the Party rules', () => {
        setCurrentRoom({ id: 'race-2', kind: 'race', index: 2, mapId: 'bulli-bay' });
        expect(document.body.classList.contains('room-race')).toBe(true);
        expect(document.body.classList.contains('room-timetrial')).toBe(false);
        expect(document.body.classList.contains('room-party')).toBe(false);
        expect(text('room-chip-mode')).toBe('RACE');
        expect(partyRulesActive()).toBe(false);
        setCurrentRoom({ id: 'timetrial-4', kind: 'timetrial', index: 4, mapId: 'bulli-bay' });
        expect(document.body.classList.contains('room-race')).toBe(true);
        expect(document.body.classList.contains('room-timetrial')).toBe(true);
        expect(text('room-chip-mode')).toBe('TIME TRIAL');
        setCurrentRoom({ id: 'party-1', kind: 'party', index: 1, mapId: 'bulli-bay' });
        expect(document.body.classList.contains('room-race')).toBe(false);
        expect(partyRulesActive()).toBe(true);
        setCurrentRoom({ id: 'freeroam-1', kind: 'freeroam', index: 1, mapId: 'bulli-bay' });
        expect(partyRulesActive()).toBe(false);
    });

    it('asks for a new race instance from a race room only with fresh (START OWN RACE)', () => {
        setCurrentRoom({ id: 'race-1', kind: 'race', index: 1, mapId: 'bulli-bay' });
        vi.advanceTimersByTime(2000);
        requestRoom('race');
        expect(sent).toEqual([]);
        requestRoom('race', { fresh: true });
        expect(sent).toEqual([{ type: 'joinRoom', kind: 'race', fresh: true }]);
        setCurrentRoom({ id: 'race-2', kind: 'race', index: 2, mapId: 'bulli-bay' });
        vi.advanceTimersByTime(2000);
    });

    it('switches from the chip menu, locked while it waits and for the 2 s cooldown', () => {
        setCurrentRoom({ id: 'freeroam-1', kind: 'freeroam', index: 1, mapId: 'bulli-bay' });
        // Past the lock of the earlier switch
        vi.advanceTimersByTime(2000);
        option('#room-chip').click();
        expect(document.getElementById('room-panel')!.hidden).toBe(false);
        expect(option('.room-option[data-room="freeroam"]').disabled).toBe(true);
        expect(option('.room-option[data-room="party"]').disabled).toBe(false);

        option('.room-option[data-room="party"]').click();
        expect(sent).toEqual([{ type: 'joinRoom', kind: 'party' }]);
        expect(preferredRoomKind()).toBe('party');
        // Waiting for the server: no second request
        expect(option('.room-option[data-room="party"]').disabled).toBe(true);
        requestRoom('party');
        expect(sent).toHaveLength(1);

        setCurrentRoom({ id: 'party-1', kind: 'party', index: 1, mapId: 'bulli-bay' });
        expect(document.getElementById('room-panel')!.hidden).toBe(true);
        // The server takes one switch per 2 s
        requestRoom('freeroam');
        expect(sent).toHaveLength(1);
        vi.advanceTimersByTime(2000);
        requestRoom('freeroam');
        expect(sent).toEqual([{ type: 'joinRoom', kind: 'party' }, { type: 'joinRoom', kind: 'freeroam' }]);
        setCurrentRoom({ id: 'freeroam-1', kind: 'freeroam', index: 1, mapId: 'bulli-bay' });
    });
});
