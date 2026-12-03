import React from 'react';
import { TRACKED_COIN_FILTERS, TRACKED_WALLET_FILTERS } from '../hooks/useTrackedFilters';
import './TrackedFilterBar.css';

const TrackedFilterBar = ({ type, value, onChange, compact = false }) => {
  const options = type === 'wallets' ? TRACKED_WALLET_FILTERS : TRACKED_COIN_FILTERS;
  return (
    <label className={`tracked-filter-bar${compact ? ' compact' : ''}`}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 7h16M7 12h10M10 17h4" />
      </svg>
      <select value={value} onChange={(event) => onChange(event.target.value)} aria-label={`Filter tracked ${type}`}>
        {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
    </label>
  );
};

export default TrackedFilterBar;
