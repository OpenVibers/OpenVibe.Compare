'use strict';
// What OpenVibe.Compare tells agents about itself (/.well-known/agent.json and /.well-known/mcp.json through
// openvibe-shared/agent-layer). Every field names something this site really serves.
module.exports = {
    id: 'compare',
    name: 'OpenVibe.Compare',
    purpose: 'Dated, source-linked comparisons: AI model ratings, prices and speed, GPU and computer prices, coding agents and OpenVibe plans, with transparent weights and missing evidence left unranked.',
    home: 'https://openvibe.compare',
    site: 'openvibe.compare',
    api: '/api/v1/comparisons',
    mcp: { transport: 'streamable-http', url: 'https://openvibe.services/mcp' },
    policy: {
        auth: ['none'],
        rateLimit: 'Public reads, no API limit published for Compare.',
    },
};
