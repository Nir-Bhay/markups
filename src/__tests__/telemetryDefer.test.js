import { describe, expect, it, vi } from 'vitest';
import { initializeTelemetry } from '../utils/telemetryBootstrap.js';

function deferredHarness({ readyState = 'loading' } = {}) {
    const scripts = [];
    const listeners = {};
    const idleCallbacks = [];
    const timeouts = [];
    const window = {
        location: new URL('https://markups.dev/blog'),
        gtag: vi.fn(),
        addEventListener: (type, cb) => { (listeners[type] ||= []).push(cb); },
        requestIdleCallback: (cb) => idleCallbacks.push(cb),
        setTimeout: (cb, ms) => timeouts.push({ cb, ms })
    };
    const document = {
        readyState,
        referrer: '',
        head: { appendChild: (script) => scripts.push(script) },
        createElement: vi.fn(() => ({}))
    };
    return { window, document, scripts, listeners, idleCallbacks, timeouts };
}

describe('deferred GA4 loading', () => {
    it('does not append the gtag script before the page load event', () => {
        const { window, document, scripts } = deferredHarness();
        initializeTelemetry({ window, document, pageTitle: 'Blog' });
        expect(scripts.map(s => s.src)).not.toContain('https://www.googletagmanager.com/gtag/js?id=G-8WMNRN5GFM');
        expect(window.gtag).toHaveBeenCalledWith('config', 'G-8WMNRN5GFM', expect.objectContaining({ page_title: 'Blog' }));
    });

    it('loads gtag after the load event and idle callback', () => {
        const { window, document, scripts, listeners, idleCallbacks } = deferredHarness();
        initializeTelemetry({ window, document, pageTitle: 'Blog' });
        expect(listeners.load).toHaveLength(1);
        listeners.load[0]();
        expect(idleCallbacks).toHaveLength(1);
        idleCallbacks[0]();
        expect(scripts.map(s => s.src)).toContain('https://www.googletagmanager.com/gtag/js?id=G-8WMNRN5GFM');
    });

    it('schedules gtag immediately when the document is already complete', () => {
        const { window, document, scripts, idleCallbacks } = deferredHarness({ readyState: 'complete' });
        initializeTelemetry({ window, document, pageTitle: 'Blog' });
        expect(idleCallbacks).toHaveLength(1);
        idleCallbacks[0]();
        expect(scripts.map(s => s.src)).toContain('https://www.googletagmanager.com/gtag/js?id=G-8WMNRN5GFM');
    });

    it('falls back to a timeout when requestIdleCallback is unavailable', () => {
        const { window, document, scripts, listeners, timeouts } = deferredHarness();
        delete window.requestIdleCallback;
        initializeTelemetry({ window, document, pageTitle: 'Blog' });
        listeners.load[0]();
        const scheduled = timeouts.find(t => t.ms === 1500);
        expect(scheduled).toBeTruthy();
        scheduled.cb();
        expect(scripts.map(s => s.src)).toContain('https://www.googletagmanager.com/gtag/js?id=G-8WMNRN5GFM');
    });
});
