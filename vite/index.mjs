import inertia from '@inertiajs/vite';

/**
 * Use the normal Inertia plugin in native builds and a Wasm-callable renderer in Workers builds.
 * @param {string} mode
 * @returns {import('vite').PluginOption}
 */
export function workersInertia(mode) {
    if (mode !== 'workers-ssr') {
        return inertia();
    }

    return [
        {
            name: 'laravel-workers:ssr',
            config() {
                return {
                    ssr: {
                        noExternal: true,
                        resolve: { conditions: ['workerd', 'worker', 'module', 'browser', 'production'] },
                    },
                    build: {
                        outDir: 'workers/.ssr',
                        ssrManifest: false,
                        rollupOptions: { output: { entryFileNames: 'render.mjs', codeSplitting: false } },
                    },
                };
            },
        },
        inertia({
            frameworks: {
                package: '@inertiajs/react',
                extensions: ['.tsx', '.jsx'],
                extractDefault: true,
                ssr: (configure) => `
                    import { renderToString } from 'react-dom/server';
                    const renderer = ${configure};
                    export async function renderPage(page) {
                        const render = await renderer;
                        return render(page, renderToString);
                    }
                `,
            },
        }),
    ];
}
