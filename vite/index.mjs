import inertia from '@inertiajs/vite';

const renderers = {
    react: { package: '@inertiajs/react', extensions: ['.tsx', '.jsx'], extractDefault: true, module: 'react-dom/server', render: 'renderToString' },
    vue: { package: '@inertiajs/vue3', extensions: ['.vue'], extractDefault: true, module: 'vue/server-renderer', render: 'renderToString' },
    svelte: { package: '@inertiajs/svelte', extensions: ['.svelte'], extractDefault: false, module: 'svelte/server', render: 'render' },
};

/**
 * Use the normal Inertia plugin in native builds and a Wasm-callable renderer in Workers builds.
 * @param {string} [mode]
 * @param {keyof typeof renderers} framework
 * @returns {import('vite').PluginOption}
 */
export function workersInertia(mode, framework = 'react') {
    if (mode !== undefined && mode !== 'workers-ssr') {
        return inertia();
    }

    const renderer = renderers[framework];
    const plugins = [
        {
            name: 'laravel-workers:ssr',
            config() {
                return {
                    ssr: {
                        noExternal: true,
                        resolve: { conditions: ['workerd', 'worker', 'module', 'browser', 'production'] },
                    },
                    build: {
                        outDir: 'target/workers/ssr',
                        ssrManifest: false,
                        rollupOptions: { output: { entryFileNames: 'render.mjs', codeSplitting: false } },
                    },
                };
            },
        },
        inertia({
            frameworks: {
                package: renderer.package,
                extensions: renderer.extensions,
                extractDefault: renderer.extractDefault,
                ssr: (configure) => `
                    import { ${renderer.render} as renderHtml } from '${renderer.module}';
                    const renderer = ${configure};
                    export async function renderPage(page) {
                        const render = await renderer;
                        return render(page, renderHtml);
                    }
                `,
            },
        }),
    ];

    if (mode === 'workers-ssr') {
        return plugins;
    }

    return [
        { ...inertia(), apply: (_, env) => env.mode !== 'workers-ssr' },
        ...plugins.map(plugin => ({ ...plugin, apply: (_, env) => env.mode === 'workers-ssr' })),
    ];
}
