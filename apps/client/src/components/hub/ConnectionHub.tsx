// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Connection Hub - Default home page showing connection cards
 *
 * The main dashboard view inspired by xpipe's Hub.
 */

import React from 'react';
import { ConnectionHubList } from './ConnectionHubList';

export const ConnectionHub: React.FC = () => {
  return (
    <div className="h-full w-full bg-theme-bg">
      <ConnectionHubList />
    </div>
  );
};

export default ConnectionHub;
