'use strict';

// Each phase: id, label, emoji, estimated duration (min), accent color, checklist
const PHASES = [
  {
    id: 'pre_approach', label: 'Pre-Approach', icon: '📡', durationMin: 60, color: '#0ea5e9',
    desc: 'Vessels navigating to rendezvous zone. VHF contact established.',
    checklist: [
      'VHF channel 16 contact established with partner vessel',
      'Working channel agreed (VHF 6 / 8 / 69)',
      'STS plan reviewed and approved by both masters',
      'Weather & OCIMF safety thresholds confirmed',
      'Mooring master and crew assignments confirmed',
      'Fenders inspection and deployment plan reviewed',
    ]
  },
  {
    id: 'approach', label: 'Approach', icon: '⚓', durationMin: 45, color: '#f59e0b',
    desc: 'Vessels within 2 NM. Speed reduced below 4 kn. Fenders deployed.',
    checklist: [
      'Both vessels within 2 NM of rendezvous point',
      'Speed reduced to below 4 knots',
      'Fenders deployed and secured on designated side',
      'Mooring lines flaked and ready at bow and stern',
      'Crew stationed at mooring stations',
      'Engine room on HALF-AHEAD standby',
    ]
  },
  {
    id: 'mooring', label: 'Mooring', icon: '🔗', durationMin: 30, color: '#8b5cf6',
    desc: 'Coming alongside. Mooring lines secured. Safety systems tested.',
    checklist: [
      'Heaving lines passed — mooring lines secured',
      'Min. 2 headlines + 2 sternlines + 2 spring lines confirmed',
      'Gap between vessels within OCIMF specification',
      'Manifold alignment checked — hose connected',
      'Emergency shutdown (ESD) link tested between vessels',
      'Pre-transfer inspection completed and signed by both masters',
    ]
  },
  {
    id: 'transfer', label: 'Transfer', icon: '🛢️', durationMin: 180, color: '#22c55e',
    desc: 'STS cargo transfer in progress. Continuous monitoring active.',
    checklist: [
      'Initial flow at 20% — no deck or manifold leaks confirmed',
      'Flow rate increased to agreed operational rate',
      'Ullage and quantity monitoring active (continuous)',
      'Continuous deck watch and manifold watch maintained',
      'Communication check conducted every 30 minutes',
      'Approaching target volume — flow rate reduced to 20%',
    ]
  },
  {
    id: 'departure', label: 'Departure', icon: '🚢', durationMin: 20, color: '#64748b',
    desc: 'Transfer complete. Lines released. Vessels separating safely.',
    checklist: [
      'Final transfer quantity confirmed and agreed by both parties',
      'All valves closed — hose disconnected and blanked',
      'All mooring lines released and clear of water',
      'Fenders retrieved and secured onboard',
      'Safe separation distance achieved (> 0.5 NM)',
      'STS operation log completed and countersigned by both masters',
    ]
  },
];

module.exports = { PHASES };
