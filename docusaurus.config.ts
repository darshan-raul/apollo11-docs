import {themes as prismThemes} from 'prism-react-renderer';
import type {Config} from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';

const config: Config = {
  title: 'Apollo 11',
  tagline: 'Your Kubernetes mission, from Launchpad to orbit',
  favicon: 'img/favicon.ico',

  future: {
    v4: true,
  },

  url: 'https://apollo11.darshanraul.cloud',
  baseUrl: '/',

  organizationName: 'darshan-raul',
  projectName: 'apollo11-docs',

  onBrokenLinks: 'throw',
  markdown: {
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: 'throw',
      onBrokenMarkdownImages: 'throw',
    },
  },

  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  themes: [
    '@docusaurus/theme-mermaid',
    [
      '@easyops-cn/docusaurus-search-local',
      {
        hashed: true,
        indexDocs: true,
        indexBlog: false,
        docsRouteBasePath: '/docs',
        highlightSearchTermsOnTargetPage: true,
        searchResultLimits: 8,
      },
    ],
  ],

  // Geist is the homepage display face; the docs keep the Infima stack.
  headTags: [
    {tagName: 'link', attributes: {rel: 'preconnect', href: 'https://fonts.googleapis.com'}},
    {tagName: 'link', attributes: {rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: 'anonymous'}},
  ],
  stylesheets: [
    'https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap',
  ],

  presets: [
    [
      'classic',
      {
        docs: {
          sidebarPath: './sidebars.ts',
          routeBasePath: 'docs',
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
      } satisfies Preset.Options,
    ],
  ],

  plugins: ['docusaurus-plugin-image-zoom'],

  themeConfig: {
    mermaid: {
      theme: { light: 'default', dark: 'dark' },
      options: {
        fontFamily: "'Geist', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
        flowchart: {
          curve: 'basis',
          padding: 16,
          nodeSpacing: 44,
          rankSpacing: 52,
          htmlLabels: true,
        },
      },
    },
    colorMode: {
      defaultMode: 'dark',
      disableSwitch: false,
      respectPrefersColorScheme: true,
    },
    navbar: {
      title: 'Apollo 11',
      items: [
        {to: '/docs', label: 'Flight Plan', position: 'left'},
        {to: '/docs/start/prerequisites', label: 'Start Learning', position: 'left'},
        {
          type: 'dropdown',
          label: 'Mission Stages',
          position: 'left',
          items: [
            {to: '/docs/missions/launchpad', label: 'Launchpad: Containers'},
            {to: '/docs/missions/ignition', label: 'Ignition: First Cluster'},
            {to: '/docs/missions/liftoff', label: 'Stage 1: Liftoff'},
            {to: '/docs/missions/guidance', label: 'Stage 2: Guidance'},
            {to: '/docs/missions/mission-data', label: 'Stage 3: Mission Data'},
            {to: '/docs/missions/flight-control', label: 'Stage 4: Flight Control'},
            {to: '/docs/missions/payload-integration', label: 'Stage 5: Payload Integration'},
            {to: '/docs/missions/mission-operations', label: 'Stage 6: Mission Operations'},
            {to: '/docs/missions/orbital-maneuvering', label: 'Stage 7: Orbital Maneuvering'},
          ],
        },
        {
          type: 'dropdown',
          label: 'Beyond Orbit',
          position: 'left',
          items: [
            {to: '/docs/missions/command-module', label: 'Command Module: Security (Planned)'},
            {to: '/docs/missions/lunar-orbit', label: 'Lunar Orbit: Cloud & Recovery (Planned)'},
            {to: '/docs/stage-10', label: 'Mission Extensions (2 Live + Planned)'},
            {to: '/docs/stage-11', label: 'Towards Mars (Planned)'},
            {to: '/docs/status', label: 'Mission Status'},
          ],
        },
        {
          type: 'dropdown',
          label: 'Flight Kit',
          position: 'left',
          items: [
            {to: '/docs/labs/setup', label: 'Prepare Your Launchpad'},
            {to: '/docs/labs/local-access', label: 'Local Gateway Access'},
            {to: '/docs/learn/capstone/a-booking-through-kubernetes', label: 'Capstone: Follow a Booking'},
            {to: '/docs/capstone', label: 'Capstone Challenge'},
            {to: '/docs/troubleshooting', label: 'Troubleshooting Bible'},
            {to: '/docs/command-reference', label: 'Command Cheat Sheet'},
            {to: '/docs/glossary', label: 'Kubernetes Glossary'},
          ],
        },
        {
          href: 'https://github.com/darshan-raul/Apollo11',
          label: 'GitHub Lab Repo',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Course',
          items: [
            {label: 'Flight Plan & Overview', to: '/docs'},
            {label: 'Start Learning', to: '/docs/start/prerequisites'},
            {label: 'Launchpad: Containers', to: '/docs/missions/launchpad'},
            {label: 'Stage 7: Scaling', to: '/docs/missions/orbital-maneuvering'},
          ],
        },
        {
          title: 'Labs & Reference',
          items: [
            {label: 'Prepare Your Launchpad', to: '/docs/labs/setup'},
            {label: 'Capstone Challenge', to: '/docs/capstone'},
            {label: 'Command Cheat Sheet', to: '/docs/command-reference'},
            {label: 'Mission Status', to: '/docs/status'},
          ],
        },
        {
          title: 'Repository',
          items: [
            {label: 'Apollo11 Lab Repo', href: 'https://github.com/darshan-raul/Apollo11'},
            {label: 'Apollo11 Docs Repo', href: 'https://github.com/darshan-raul/apollo11-docs'},
            {label: 'Report a Docs Issue', href: 'https://github.com/darshan-raul/apollo11-docs/issues/new'},
          ],
        },
      ],
      copyright: `Copyright © ${new Date().getFullYear()} Apollo 11. Built with Docusaurus.`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
    },
    zoom: {
      selector: '.markdown img',
      background: {
        light: 'rgb(255, 255, 255)',
        dark: 'rgb(50, 50, 50)',
      },
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
