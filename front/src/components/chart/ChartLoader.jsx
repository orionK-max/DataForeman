import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Box, CircularProgress, Alert } from '@mui/material';
import ChartRenderer from '../chartComposer/ChartRenderer';
import chartComposerService from '../../services/chartComposerService';

/**
 * ChartLoader - Unified chart component that encapsulates all chart logic
 * 
 * Features:
 * - Loads chart configuration by ID
 * - Handles time mode (Fixed, Rolling, Shifted)
 * - Auto-refresh for Rolling/Shifted modes
 * - Data querying and caching
 * - Consistent behavior across Dashboard, Chart Composer, TV Mode, etc.
 * 
 * @param {string} chartId - Chart ID to load
 * @param {boolean} compactMode - Whether to use compact mode (no controls)
 * @param {number} height - Chart height in pixels
 * @param {boolean} showPreferencesButton - Whether to show preferences button
 * @param {object} overrideTimeRange - Optional time range override (for dashboard global time sync)
 * @param {boolean} autoRefreshEnabled - Whether to enable auto-refresh (auto-enabled for rolling/shifted)
 * @param {number} refreshInterval - Refresh interval in seconds (default: 5)
 * @param {function} onChartLoaded - Callback when chart is loaded
 * @param {function} onDataUpdated - Callback when data is updated
 */
const ChartLoader = ({
  chartId,
  compactMode = false,
  height = 360,
  showPreferencesButton = false,
  overrideTimeRange = null,
  autoRefreshEnabled = null, // null = auto-decide based on time mode
  refreshInterval = 5,
  onChartLoaded = null,
  onDataUpdated = null,
  // Pass-through props for ChartRenderer
  saveButton = null,
  hasUnsavedChanges = false,
  onPreferencesClose = null,
  onResetZoom = null,
  contextType = 'dashboard', // 'composer', 'dashboard', 'diagnostic', 'flow-monitor'
}) => {
  // Chart metadata
  const [chart, setChart] = useState(null);
  const [chartConfig, setChartConfig] = useState(null);
  const [chartName, setChartName] = useState('');
  
  // Time mode settings
  const [timeMode, setTimeMode] = useState('fixed');
  const [timeDuration, setTimeDuration] = useState(3600000); // 1 hour default
  const [timeOffset, setTimeOffset] = useState(0);
  const [fixedTimeRange, setFixedTimeRange] = useState(null);
  
  // Data and state
  const [chartData, setChartData] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadingChart, setLoadingChart] = useState(false);
  const [error, setError] = useState('');
  
  // Write-on-change metadata for heartbeat feature
  const [tagMetadata, setTagMetadata] = useState({});
  const [lastValuesBefore, setLastValuesBefore] = useState({});

  // Smart compression fallback warning
  const [compressionError, setCompressionError] = useState(false);
  
  // Auto-refresh
  const [isAutoRefresh, setIsAutoRefresh] = useState(false);
  const refreshTimerRef = useRef(null);
  const hasQueriedRef = useRef(false); // Track if we've done initial query
  const queryDataRef = useRef(null); // Stable reference to queryData function
  const prevOverrideRef = useRef(null); // Track previous override value (start with null to detect initial override)
  const tagMetaCacheRef = useRef(null); // Cache tag metadata — static data, only fetch once per chart load

  // Live/auto-refresh delta state (see temp/mqtt-broker-flapping-fixes-plan.md item #4).
  // Mirrors the same mechanism in ChartComposerContext.jsx: instead of recomputing the full
  // min/max envelope every background-refresh tick, keep a per-tag map of bucket_id -> point
  // that's incrementally updated from small server "delta" responses. Only used for background
  // (auto-refresh) queries — the initial/manual load keeps the original full query untouched.
  const liveBucketMapRef = useRef(new Map()); // tag_id -> Map(bucket_id -> point)
  const liveBucketWidthRef = useRef(new Map()); // tag_id -> bucketWidthMs
  const liveSinceTsRef = useRef(null); // cursor for next delta request
  const liveSessionKeyRef = useRef(null); // detects when tag selection / time basis changed
  const refreshInFlightRef = useRef(false); // skip ticks while a background refresh is running
  
  // Load chart configuration
  useEffect(() => {
    let alive = true;
    hasQueriedRef.current = false; // Reset query flag when loading new chart
    tagMetaCacheRef.current = null; // Invalidate tag metadata cache when chart changes
    liveBucketMapRef.current = new Map(); // Reset live delta state when loading new chart
    liveBucketWidthRef.current = new Map();
    liveSinceTsRef.current = null;
    liveSessionKeyRef.current = null;

    (async () => {
      setLoadingChart(true);
      setError('');
      
      try {
        const loadedChart = await chartComposerService.getChart(chartId);
        if (!alive) return;
        
        setChart(loadedChart);
        setChartName(loadedChart.name || '');
        
        // Only set config if it's actually different to avoid re-render loops
        const newConfig = loadedChart.options || null;
        setChartConfig(prevConfig => {
          const prevStr = JSON.stringify(prevConfig);
          const newStr = JSON.stringify(newConfig);
          return prevStr === newStr ? prevConfig : newConfig;
        });
        
        // Extract time mode settings
        const mode = loadedChart.time_mode || 'fixed';
        // Parse as numbers (backend returns bigint as strings)
        const duration = loadedChart.time_duration ? parseInt(loadedChart.time_duration, 10) : 3600000;
        const offset = loadedChart.time_offset ? parseInt(loadedChart.time_offset, 10) : 0;
        
        setTimeMode(mode);
        setTimeDuration(duration);
        setTimeOffset(offset);
        
        if (mode === 'fixed' && loadedChart.time_from && loadedChart.time_to) {
          setFixedTimeRange({
            from: new Date(loadedChart.time_from),
            to: new Date(loadedChart.time_to),
          });
        } else {
          setFixedTimeRange(null);
        }
        
        // Auto-enable refresh for rolling/shifted modes
        if (autoRefreshEnabled !== null) {
          setIsAutoRefresh(autoRefreshEnabled);
        } else if (mode === 'rolling' || mode === 'shifted') {
          setIsAutoRefresh(true);
        } else {
          setIsAutoRefresh(false);
        }
        
        if (onChartLoaded) {
          onChartLoaded(loadedChart);
        }
      } catch (err) {
        if (alive) {
          setError(err.message || 'Failed to load chart');
          console.error('Failed to load chart:', err);
        }
      } finally {
        if (alive) setLoadingChart(false);
      }
    })();

    return () => { alive = false; };
  }, [chartId, autoRefreshEnabled, onChartLoaded]);

  // Disable auto-refresh when time range is overridden (from dashboard sync)
  useEffect(() => {
    if (overrideTimeRange && isAutoRefresh) {
      setIsAutoRefresh(false);
    }
  }, [overrideTimeRange, isAutoRefresh]);

  // Calculate effective time range based on time mode
  const calculateTimeRange = useCallback(() => {
    // Helper to ensure we have Date objects
    const ensureDateObject = (value) => {
      if (!value) return null;
      if (value instanceof Date) return value;
      if (typeof value === 'number') return new Date(value);
      if (typeof value === 'string') return new Date(value);
      return null;
    };
    
    // Time sync override ALWAYS takes precedence (when active)
    if (overrideTimeRange) {
      return {
        from: ensureDateObject(overrideTimeRange.from),
        to: ensureDateObject(overrideTimeRange.to),
      };
    }
    
    // For fixed mode charts WITH a saved time range, use the saved range
    if (timeMode === 'fixed' && fixedTimeRange) {
      return fixedTimeRange;
    }
    
    const now = new Date();
    
    if (timeMode === 'rolling') {
      return {
        from: new Date(now.getTime() - timeDuration),
        to: now,
      };
    } else if (timeMode === 'shifted') {
      const delayedNow = now.getTime() - timeOffset;
      return {
        from: new Date(delayedNow - timeDuration),
        to: new Date(delayedNow),
      };
    } else {
      // Fixed mode fallback (no saved range)
      return {
        from: new Date(now.getTime() - 3600000),
        to: now,
      };
    }
  }, [timeMode, timeDuration, timeOffset, fixedTimeRange, overrideTimeRange]);

  // Query chart data
  const queryData = useCallback(async (isBackgroundRefresh = false, rangeOverride = null) => {
    const tags = chartConfig?.tags || [];
    
    if (!chartConfig || tags.length === 0) {
      return;
    }

    const effectiveTimeRange = rangeOverride || calculateTimeRange();
    
    if (!effectiveTimeRange || !effectiveTimeRange.from || !effectiveTimeRange.to) {
      return;
    }

    // Only show loading spinner for initial loads, not background refreshes
    if (!isBackgroundRefresh) {
      setLoading(true);
    }
    setError('');
    setCompressionError(false);

    try {
      // Get tag IDs
      const tagIds = tags.map(t => t.tag_id).filter(Boolean);
      
      if (tagIds.length === 0) {
        setChartData([]);
        // Only reset loading state if this was an initial load
        if (!isBackgroundRefresh) {
          setLoading(false);
        }
        return;
      }

      // Fetch tag metadata to get connection_ids and write-on-change settings.
      // Metadata is static data (connection_id, on_change config, poll rates) — cache it after
      // first load and reuse on subsequent background refreshes to avoid repeated DB queries.
      if (!tagMetaCacheRef.current) {
        const tagMetaResponse = await chartComposerService.getTagMetadata(tagIds);
        tagMetaCacheRef.current = tagMetaResponse.items || [];
        // Update state once so ChartRenderer receives the initial metadata
        const metadataObj = {};
        tagMetaCacheRef.current.forEach(meta => { metadataObj[meta.tag_id] = meta; });
        setTagMetadata(metadataObj);
      }
      const tagMeta = tagMetaCacheRef.current;
      const metaMap = new Map(tagMeta.map(t => [t.tag_id, t]));

      // Group tags by connection_id
      const tagsByConnection = new Map();
      
      tagIds.forEach(tagId => {
        const meta = metaMap.get(tagId);
        
        if (!meta || !meta.connection_id) {
          return;
        }
        
        const connId = meta.connection_id;
        if (!tagsByConnection.has(connId)) {
          tagsByConnection.set(connId, []);
        }
        tagsByConnection.get(connId).push(tagId);
      });

      // Reset live delta state whenever the tag selection or time-window basis changes
      // (same session-key guard as ChartComposerContext.jsx - must NOT reset every tick).
      if (isBackgroundRefresh) {
        const sessionKey = JSON.stringify([tagIds.slice().sort((a, b) => a - b), timeMode, timeOffset, timeDuration]);
        if (liveSessionKeyRef.current !== sessionKey) {
          liveBucketMapRef.current = new Map();
          liveBucketWidthRef.current = new Map();
          liveSinceTsRef.current = null;
          liveSessionKeyRef.current = sessionKey;
        }
        // Defensive guard: if the cursor is at/after the new window's end (e.g. a fast
        // mode/offset change), sending it would ask for an empty/invalid range.
        const effectiveToIso = typeof effectiveTimeRange.to === 'string' ? effectiveTimeRange.to : effectiveTimeRange.to.toISOString();
        if (liveSinceTsRef.current && liveSinceTsRef.current >= effectiveToIso) {
          liveBucketMapRef.current = new Map();
          liveBucketWidthRef.current = new Map();
          liveSinceTsRef.current = null;
        }
      }

      // Query each connection
      const results = [];
      const lastValsBeforeObj = {};
      let usedDelta = false;
      
      for (const [connId, tagIds] of tagsByConnection.entries()) {
        const fromIso = typeof effectiveTimeRange.from === 'string' ? effectiveTimeRange.from : effectiveTimeRange.from.toISOString();
        const toIso = typeof effectiveTimeRange.to === 'string' ? effectiveTimeRange.to : effectiveTimeRange.to.toISOString();
        const response = await chartComposerService.queryData({
          conn_id: connId,
          tag_ids: tagIds,
          from: fromIso,
          to: toIso,
          limit: 10000,
          // Live delta mode: only for background (auto-refresh) queries - the expensive,
          // reshuffle-prone full envelope recompute is what we're avoiding here.
          ...(isBackgroundRefresh ? { since_ts: liveSinceTsRef.current || fromIso } : {}),
        });

        if (isBackgroundRefresh && response?.delta) {
          usedDelta = true;
          const deltaItems = Array.isArray(response.items) ? response.items : [];
          for (const item of deltaItems) {
            if (!item.bucket_id) continue;
            if (!liveBucketMapRef.current.has(item.tag_id)) {
              liveBucketMapRef.current.set(item.tag_id, new Map());
            }
            const tagBuckets = liveBucketMapRef.current.get(item.tag_id);
            tagBuckets.set(item.bucket_id, item);
            // Raw points make the "latest value" fallback redundant.
            if (String(item.bucket_id).split(':')[2] === 'raw') tagBuckets.delete(`${item.tag_id}:last`);
          }
          if (response.bucket_width_ms && typeof response.bucket_width_ms === 'object') {
            for (const [tagId, width] of Object.entries(response.bucket_width_ms)) {
              if (Number.isFinite(width) && width > 0) {
                liveBucketWidthRef.current.set(Number(tagId), width);
              }
            }
          }
          liveSinceTsRef.current = response.since_ts || toIso;
        } else if (response.items) {
          results.push(...response.items);
        }
        
        // Store last values before query range for write-on-change tags
        if (response.last_values_before) {
          Object.assign(lastValsBeforeObj, response.last_values_before);
        }

        if (response.compression_error) {
          setCompressionError(true);
        }
      }

      // Flatten merged bucket maps (evicting anything that aged out of the visible window)
      // into the results array - plain filter/merge, not recomputation.
      if (usedDelta) {
        const fromMs = (typeof effectiveTimeRange.from === 'string' ? new Date(effectiveTimeRange.from) : effectiveTimeRange.from).getTime();
        const toMs = (typeof effectiveTimeRange.to === 'string' ? new Date(effectiveTimeRange.to) : effectiveTimeRange.to).getTime();
        for (const [tagId, bucketMap] of liveBucketMapRef.current.entries()) {
          const width = liveBucketWidthRef.current.get(tagId);
          const openIdx = Number.isFinite(width) && width > 0 ? Math.floor(toMs / width) : null;
          for (const [bucketId, point] of bucketMap.entries()) {
            const parts = String(bucketId).split(':');
            // Raw points of a bucket that has since closed were replaced by its min/max.
            if (parts[2] === 'raw' && openIdx !== null && Number(parts[1]) < openIdx) {
              bucketMap.delete(bucketId);
              continue;
            }
            if (Number.isFinite(width) && width > 0) {
              const bucketIdx = Number(parts[1]);
              const bucketEndMs = (bucketIdx + 1) * width;
              if (bucketEndMs <= fromMs) {
                bucketMap.delete(bucketId);
                continue;
              }
            }
            results.push(point);
          }
        }
        results.sort((a, b) => new Date(a.ts) - new Date(b.ts));
      }
      
      setLastValuesBefore(lastValsBeforeObj);
      setChartData(results);
      
      if (onDataUpdated) {
        onDataUpdated(results);
      }
    } catch (err) {
      const errorMsg = err.message || 'Failed to query data';
      setError(errorMsg);
    } finally {
      // Only reset loading state if this was an initial load (not a background refresh)
      if (!isBackgroundRefresh) {
        setLoading(false);
      }
    }
  }, [chartConfig, calculateTimeRange, onDataUpdated]);

  // Keep queryDataRef up to date
  useEffect(() => {
    queryDataRef.current = queryData;
  }, [queryData]);

  // Scroll back or forward by 50% of the current window, stops live mode
  const handleScrollTime = useCallback((direction) => {
    const current = calculateTimeRange();
    if (!current?.from || !current?.to) return;
    const from = current.from instanceof Date ? current.from : new Date(current.from);
    const to   = current.to   instanceof Date ? current.to   : new Date(current.to);
    const step  = (to.getTime() - from.getTime()) * 0.5;
    const shift = direction === 'back' ? -step : step;
    const newRange = {
      from: new Date(from.getTime() + shift),
      to:   new Date(to.getTime()   + shift),
    };
    setIsAutoRefresh(false);
    setTimeMode('fixed');
    setFixedTimeRange(newRange);
    // Pass range directly to avoid stale closure on state updates
    queryDataRef.current?.(false, newRange);
  }, [calculateTimeRange, setIsAutoRefresh, setTimeMode, setFixedTimeRange]);

  // Auto-query once when chart config is loaded
  useEffect(() => {
    // Only run initial query once when chartConfig is first set
    if (chartConfig && !hasQueriedRef.current) {
      hasQueriedRef.current = true;
      queryDataRef.current?.(false); // false = initial load, show loading spinner
    }
  }, [chartConfig]); // Only depend on chartConfig, not queryData

  // Re-query when overrideTimeRange changes (for time sync)
  useEffect(() => {
    // Only re-query if:
    // 1. Chart config is loaded
    // 2. The override value has actually changed (not just initial mount/re-render)
    const overrideChanged = prevOverrideRef.current !== overrideTimeRange;
    
    if (chartConfig && overrideChanged) {
      queryDataRef.current?.(false); // Re-query with new time range (or original if override is null)
    }
    
    // Update previous value for next comparison
    prevOverrideRef.current = overrideTimeRange;
  }, [overrideTimeRange, chartConfig, chartId]);

  // Auto-refresh timer
  useEffect(() => {
    if (isAutoRefresh && chartConfig) {
      // Clear any existing timer
      if (refreshTimerRef.current) {
        clearInterval(refreshTimerRef.current);
      }
      
      // Get saved refresh interval preferences from chart options
      const savedRefreshValue = chartConfig.refreshIntervalValue;
      const savedCustomInterval = chartConfig.customRefreshInterval;
      
      // Calculate effective refresh interval based on saved preference or prop
      let effectiveInterval;
      
      if (savedRefreshValue === 'auto' || !savedRefreshValue) {
        // Auto mode: use fastest poll rate from tags
        const tags = chartConfig?.tags || [];
        if (tags.length > 0) {
          const pollRates = tags
            .filter(tag => tag.poll_rate_ms)
            .map(tag => tag.poll_rate_ms);
          
          if (pollRates.length > 0) {
            effectiveInterval = Math.min(...pollRates);
          } else {
            effectiveInterval = refreshInterval * 1000; // Fall back to prop when no poll rates stored
          }
        } else {
          effectiveInterval = refreshInterval * 1000; // Fallback to prop
        }
      } else if (savedRefreshValue === 'custom') {
        // Custom mode: use saved custom interval
        effectiveInterval = (savedCustomInterval || refreshInterval) * 1000;
      } else {
        // Preset mode (0.5, 1, 5, etc.): use the saved value
        effectiveInterval = savedRefreshValue * 1000;
      }
      
      // Set up new timer - pass true to indicate background refresh (no loading spinner)
      refreshTimerRef.current = setInterval(async () => {
        if (refreshInFlightRef.current) return;
        refreshInFlightRef.current = true;
        try {
          await queryDataRef.current?.(true); // Use ref to avoid dependency on queryData
        } finally {
          refreshInFlightRef.current = false;
        }
      }, effectiveInterval);
      
      return () => {
        if (refreshTimerRef.current) {
          clearInterval(refreshTimerRef.current);
        }
      };
    }
  }, [isAutoRefresh, chartConfig, refreshInterval]); // Removed queryData dependency

  // Loading state
  if (loadingChart) {
    return (
      <Box sx={{ height, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <CircularProgress />
      </Box>
    );
  }

  // Error state
  if (error && !chartConfig) {
    return (
      <Box sx={{ height, display: 'flex', alignItems: 'center', justifyContent: 'center', p: 2 }}>
        <Alert severity="error">{error}</Alert>
      </Box>
    );
  }

  // No chart configured
  if (!chartConfig) {
    return (
      <Box sx={{ height, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Alert severity="info">No chart configured</Alert>
      </Box>
    );
  }

  // Map yAxisId (from DB) to axisId (used by frontend) for tag configs
  const mappedTagConfigs = (chartConfig.tags || []).map(tag => {
    const { yAxisId, ...tagWithoutYAxisId } = tag;
    return {
      ...tagWithoutYAxisId,
      axisId: yAxisId || tag.axisId || 'default', // Use yAxisId from DB, fallback to axisId or default
    };
  });

  return (
    <>
      {compressionError && (
        <Alert severity="warning" sx={{ mb: 1 }}>
          Smart compression encountered an error and fell back to a basic query. Some tags may show incomplete data. Try turning off Smart Compression.
        </Alert>
      )}
      <ChartRenderer
      data={chartData}
      tagConfigs={mappedTagConfigs}
      axes={chartConfig.axes || []}
      referenceLines={chartConfig.referenceLines || []}
      overlays={chartConfig.overlays || []}
      grid={chartConfig.grid}
      background={chartConfig.background || { color: 'transparent', opacity: 1 }}
      display={chartConfig.display}
      height={height}
      loading={loading}
      showPreferencesButton={showPreferencesButton}
      compactMode={compactMode}
      contextType={contextType}
      hasUnsavedChanges={hasUnsavedChanges}
      saveButton={saveButton}
      requestedTimeRange={calculateTimeRange()}
      autoRefreshEnabled={isAutoRefresh}
      onToggleAutoRefresh={setIsAutoRefresh}
      refreshIntervalValue={refreshInterval}
      onRefreshIntervalChange={(val) => {}} // Not used in loader mode
      onPreferencesClose={onPreferencesClose}
      onResetZoom={onResetZoom || queryData}
      onScrollTime={handleScrollTime}
      options={chartConfig} // Pass full chart config for options like xAxisTickCount
      tagMetadata={tagMetadata}
      lastValuesBefore={lastValuesBefore}
      timeModeBadge={{
        mode: timeMode,
        duration: timeDuration,
        offset: timeOffset,
        show: true,
      }}
    />
    </>
  );
};

export default ChartLoader;
