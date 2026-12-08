import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  useReactTable,
  getCoreRowModel,
  getSortedRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  ColumnDef,
  flexRender,
  SortingState,
  ColumnFiltersState,
  VisibilityState,
  ColumnOrderState,
  RowSelectionState,
  FilterFn,
} from '@tanstack/react-table';
import {
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Search,
  Filter,
  Columns,
  Download,
  X,
  SlidersHorizontal,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Eye,
  Check,
  GripVertical,
  ArrowLeft,
  ArrowRight,
  RotateCcw,
  Plus,
  Trash2,
  Sparkles,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { ContextMenu, ContextMenuItem } from './ContextMenu.tsx';
import { useRouterContext } from '../../context/RouterContext.tsx';

// Custom comprehensive global filter that searches across ALL fields in the row data object
// (name, IP, profile, service, comment, routerName, notes, status, booleans, nested properties, etc.)
// regardless of column visibility or pagination, and ensures multi-word search terms match.
export const comprehensiveGlobalFilterFn: FilterFn<any> = (row, _columnId, filterValue) => {
  if (!filterValue || !String(filterValue).trim()) return true;
  const terms = String(filterValue).trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;

  const searchValues: string[] = [];

  const extract = (val: any, depth = 0) => {
    if (depth > 4 || val === null || val === undefined) return;
    if (typeof val === 'string' || typeof val === 'number') {
      searchValues.push(String(val).toLowerCase());
    } else if (typeof val === 'boolean') {
      searchValues.push(val ? 'true disabled nonaktif isolir off ya' : 'false aktif active enabled online hidup normal tidak');
    } else if (Array.isArray(val)) {
      for (const item of val) extract(item, depth + 1);
    } else if (typeof val === 'object') {
      for (const k of Object.keys(val)) {
        extract(val[k], depth + 1);
      }
    }
  };

  // 1. Search all raw object properties from data
  extract(row.original);

  // 2. Also search all formatted/computed cell values from columns
  try {
    const cells = row.getAllCells ? row.getAllCells() : [];
    for (const cell of cells) {
      try {
        const v = cell.getValue();
        if (v !== null && v !== undefined && typeof v !== 'object') {
          searchValues.push(String(v).toLowerCase());
        }
      } catch {}
    }
  } catch {}

  const fullText = searchValues.join(' ');

  // Every word typed must match somewhere in the row's data
  return terms.every((term) => fullText.includes(term));
};

// Comparator for IP addresses (e.g. 10.10.0.2 vs 10.10.0.10)
export function ipAddressComparator(rowA: any, rowB: any, columnId: string) {
  const valA = String(rowA.getValue(columnId) || '');
  const valB = String(rowB.getValue(columnId) || '');

  const numA = valA.split('.').map((p) => parseInt(p, 10));
  const numB = valB.split('.').map((p) => parseInt(p, 10));

  if (numA.length === 4 && numB.length === 4 && !numA.some(isNaN) && !numB.some(isNaN)) {
    for (let i = 0; i < 4; i++) {
      if (numA[i] !== numB[i]) {
        return numA[i] > numB[i] ? 1 : -1;
      }
    }
    return 0;
  }
  return valA.localeCompare(valB);
}

// Comparator for uptime strings (e.g. "3d 4h 12m", "14h 5m", "45m")
export function uptimeComparator(rowA: any, rowB: any, columnId: string) {
  const parseSeconds = (str: string): number => {
    if (!str) return 0;
    let sec = 0;
    const days = str.match(/(\d+)d/);
    const hrs = str.match(/(\d+)h/);
    const mins = str.match(/(\d+)m/);
    const s = str.match(/(\d+)s/);
    if (days) sec += parseInt(days[1], 10) * 86400;
    if (hrs) sec += parseInt(hrs[1], 10) * 3600;
    if (mins) sec += parseInt(mins[1], 10) * 60;
    if (s) sec += parseInt(s[1], 10);
    return sec;
  };

  return parseSeconds(rowA.getValue(columnId)) - parseSeconds(rowB.getValue(columnId));
}

// Comparator for bandwidth rate / numeric limits (e.g. "10M/10M", "100M", "512k", "1.2 Mbps")
export function bandwidthComparator(rowA: any, rowB: any, columnId: string) {
  if (columnId === 'txRate' || columnId === 'downloadRate') {
    const bpsA = rowA.original?.txBps;
    const bpsB = rowB.original?.txBps;
    if (typeof bpsA === 'number' && typeof bpsB === 'number') return bpsA - bpsB;
  }
  if (columnId === 'rxRate' || columnId === 'uploadRate') {
    const bpsA = rowA.original?.rxBps;
    const bpsB = rowB.original?.rxBps;
    if (typeof bpsA === 'number' && typeof bpsB === 'number') return bpsA - bpsB;
  }

  const parseRate = (str: string): number => {
    if (!str) return 0;
    const firstPart = str.split('/')[0].trim();
    const num = parseFloat(firstPart);
    if (isNaN(num)) return 0;
    if (firstPart.toLowerCase().includes('g')) return num * 1000000;
    if (firstPart.toLowerCase().includes('m')) return num * 1000;
    if (firstPart.toLowerCase().includes('k')) return num;
    return num;
  };

  return parseRate(rowA.getValue(columnId)) - parseRate(rowB.getValue(columnId));
}

/* ------------------------------------------------------------------ *
 *  MikroTik Winbox Filter Types & Match Engine
 * ------------------------------------------------------------------ */

export type WinboxFilterOperator =
  | 'contains'          // Mengandung kata/teks (case-insensitive)
  | 'does_not_contain'  // Tidak mengandung
  | 'equals'            // Sama persis (==)
  | 'not_equals'        // Tidak sama persis (!=)
  | 'starts_with'       // Diawali dengan
  | 'ends_with'         // Diakhiri dengan
  | 'is_empty'          // Kosong / Tidak diatur
  | 'is_not_empty';     // Terisi / Memiliki nilai

export interface WinboxFilterRule {
  id: string;
  field: string;
  operator: WinboxFilterOperator;
  value: string;
  enabled?: boolean;
}

export type WinboxMatchMode = 'and' | 'or';

export function extractFieldValue(item: any, field: string): string {
  if (!item || typeof item !== 'object') return '';

  const fLower = field.toLowerCase();

  // Canonical RouterOS / MikroTik PPPoE field aliases
  if (fLower === 'profile') {
    return String(item.profile ?? item.profileName ?? '');
  }
  if (
    fLower === 'remoteaddress' ||
    fLower === 'address' ||
    fLower === 'ip' ||
    fLower === 'ipaddress' ||
    fLower === 'target' ||
    fLower === 'ranges'
  ) {
    // Check all possible IP fields so user can filter IP across Secrets, Active, Queues, Pools
    return String(item.remoteAddress ?? item.address ?? item.target ?? item.ranges ?? item.localAddress ?? item.host ?? '');
  }
  if (fLower === 'service') {
    return String(item.service ?? '');
  }
  if (fLower === 'name' || fLower === 'username') {
    return String(item.name ?? item.username ?? '');
  }
  if (fLower === 'localaddress') {
    return String(item.localAddress ?? '');
  }
  if (fLower === 'callerid' || fLower === 'mac') {
    return String(item.callerId ?? item.lastCallerId ?? '');
  }
  if (fLower === 'comment' || fLower === 'notes') {
    return String(item.comment ?? item.notes ?? '');
  }
  if (fLower.includes('status')) {
    if (item.disabled !== undefined) {
      return item.disabled ? 'disabled nonaktif isolir' : item.isActive ? 'aktif active online' : 'offline';
    }
    return String(item.status ?? (item.isActive ? 'aktif active online' : 'offline'));
  }
  if (fLower.includes('router')) {
    return String(item.routerName ?? item.routerId ?? '');
  }

  // Direct property fallback
  if (item[field] !== undefined && item[field] !== null) {
    if (typeof item[field] === 'boolean') {
      return item[field] ? 'true ya yes' : 'false tidak no';
    }
    return String(item[field]);
  }

  return '';
}

export function evaluateWinboxRule(rule: WinboxFilterRule, item: any): boolean {
  if (rule.enabled === false) return true;
  const rawValue = extractFieldValue(item, rule.field);
  const val = rawValue.trim().toLowerCase();
  const target = (rule.value || '').trim().toLowerCase();

  switch (rule.operator) {
    case 'contains':
      if (!target) return true;
      return val.includes(target);
    case 'does_not_contain':
      if (!target) return true;
      return !val.includes(target);
    case 'equals':
      if (!target) return true;
      return val === target;
    case 'not_equals':
      if (!target) return true;
      return val !== target;
    case 'starts_with':
      if (!target) return true;
      return val.startsWith(target);
    case 'ends_with':
      if (!target) return true;
      return val.endsWith(target);
    case 'is_empty':
      return val === '' || val === '—' || val === 'none' || val === 'null' || val === 'undefined';
    case 'is_not_empty':
      return val !== '' && val !== '—' && val !== 'none' && val !== 'null' && val !== 'undefined';
    default:
      return true;
  }
}

export interface DataTableProps<TData> {
  data: TData[];
  columns: ColumnDef<TData, any>[];
  tableId: string;
  searchPlaceholder?: string;
  getRowId?: (row: TData) => string;
  onRowClick?: (row: TData) => void;
  onRowDoubleClick?: (row: TData) => void;
  getContextMenuItems?: (row: TData) => ContextMenuItem[];
  isRowDisabled?: (row: TData) => boolean;
  isRowDynamic?: (row: TData) => boolean;
  emptyMessage?: string;
  topToolbarActions?: React.ReactNode;
  renderMobileCard?: (row: TData, isSelected: boolean, onSelect: () => void) => React.ReactNode;
  onSelectionChange?: (selectedRows: TData[]) => void;
  loading?: boolean;
}

export function DataTable<TData extends object>({
  data,
  columns,
  tableId,
  searchPlaceholder = 'Cari (nama, ip, profile, komentar)...',
  getRowId = (row: any) => row.name || row.id || JSON.stringify(row),
  onRowClick,
  onRowDoubleClick,
  getContextMenuItems,
  isRowDisabled,
  isRowDynamic,
  emptyMessage = 'Tidak ada data ditemukan.',
  topToolbarActions,
  renderMobileCard,
  onSelectionChange,
  loading = false,
}: DataTableProps<TData>) {
  // Persistence for column visibility
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(() => {
    const saved = localStorage.getItem(`pppoe_tbl_col_${tableId}`);
    return saved ? JSON.parse(saved) : {};
  });

  // Persistence for column order (draggable / movable columns)
  const [columnOrder, setColumnOrder] = useState<ColumnOrderState>(() => {
    const saved = localStorage.getItem(`pppoe_tbl_order_${tableId}`);
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch {}
    }
    return [];
  });

  // Drag and drop column state
  const [draggedColId, setDraggedColId] = useState<string | null>(null);
  const [dragOverColId, setDragOverColId] = useState<string | null>(null);
  const [dropSide, setDropSide] = useState<'left' | 'right' | null>(null);

  const [sorting, setSorting] = useState<SortingState>([]);
  const [globalFilter, setGlobalFilter] = useState('');
  const [debouncedGlobalFilter, setDebouncedGlobalFilter] = useState('');
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([]);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [pageSize, setPageSize] = useState<number>(50);
  const [isColumnPickerOpen, setIsColumnPickerOpen] = useState(false);
  const [isMobileFilterOpen, setIsMobileFilterOpen] = useState(false);
  const [viewMode, setViewMode] = useState<'table' | 'cards'>('table');

  // MikroTik Winbox Multi-Filter State
  const [filterRules, setFilterRules] = useState<WinboxFilterRule[]>(() => {
    try {
      const saved = localStorage.getItem(`pppoe_tbl_winbox_rules_${tableId}`);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {}
    return [];
  });

  const [filterMatchMode, setFilterMatchMode] = useState<WinboxMatchMode>(() => {
    return (localStorage.getItem(`pppoe_tbl_winbox_mode_${tableId}`) as WinboxMatchMode) || 'and';
  });

  const [isFilterEnabled, setIsFilterEnabled] = useState<boolean>(true);
  const [isFilterPanelOpen, setIsFilterPanelOpen] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(`pppoe_tbl_winbox_rules_${tableId}`);
      return Boolean(saved && JSON.parse(saved).length > 0);
    } catch {
      return false;
    }
  });

  // Persist filter rules & mode to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(`pppoe_tbl_winbox_rules_${tableId}`, JSON.stringify(filterRules));
      localStorage.setItem(`pppoe_tbl_winbox_mode_${tableId}`, filterMatchMode);
    } catch {}
  }, [filterRules, filterMatchMode, tableId]);

  // Compute field options available for filtering (canonical MikroTik fields + column headers)
  const filterFieldOptions = useMemo(() => {
    const list: { id: string; label: string }[] = [];
    const seen = new Set<string>();

    const addOpt = (id: string, label: string) => {
      const key = id.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push({ id, label });
      }
    };

    // Canonical MikroTik PPPoE fields first
    addOpt('profile', 'Profile');
    addOpt('remoteAddress', 'IP Address (Remote / Local)');
    addOpt('service', 'Service (pppoe, any, etc)');
    addOpt('name', 'Name (Username)');
    addOpt('comment', 'Comment / Catatan');
    addOpt('localAddress', 'Local Address');
    addOpt('callerId', 'Caller ID / MAC');
    addOpt('status', 'Status (Aktif / Disabled)');
    addOpt('routerName', 'Router');

    // Add any table columns
    columns.forEach((c) => {
      const colId = (c as any).accessorKey || c.id;
      if (!colId || colId === 'select' || colId === 'actions') return;
      let label = typeof c.header === 'string' ? c.header : colId;
      if (colId === 'statusIcon') label = 'Status';
      addOpt(colId, label);
    });

    return list;
  }, [columns]);

  // Active filter rules (enabled and with a search target or empty check)
  const activeRules = useMemo(() => {
    return filterRules.filter(
      (r) =>
        r.enabled !== false &&
        (r.operator === 'is_empty' || r.operator === 'is_not_empty' || (r.value && r.value.trim().length > 0))
    );
  }, [filterRules]);

  // Filter data according to Winbox rules (AND / OR)
  const winboxFilteredData = useMemo(() => {
    if (!isFilterEnabled || activeRules.length === 0) return data;

    return data.filter((item) => {
      if (filterMatchMode === 'and') {
        return activeRules.every((rule) => evaluateWinboxRule(rule, item));
      } else {
        return activeRules.some((rule) => evaluateWinboxRule(rule, item));
      }
    });
  }, [data, activeRules, filterMatchMode, isFilterEnabled]);

  // Add a new rule row
  const addFilterRule = (field?: string, operator?: WinboxFilterOperator, value?: string) => {
    const defaultField = field || filterFieldOptions[0]?.id || 'profile';
    const newRule: WinboxFilterRule = {
      id: `rule-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      field: defaultField,
      operator: operator || 'contains',
      value: value || '',
      enabled: true,
    };
    setFilterRules((prev) => [...prev, newRule]);
    setIsFilterPanelOpen(true);
    setIsFilterEnabled(true);
  };

  const updateFilterRule = (id: string, patch: Partial<WinboxFilterRule>) => {
    setFilterRules((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const removeFilterRule = (id: string) => {
    setFilterRules((prev) => prev.filter((r) => r.id !== id));
  };

  const clearAllFilters = () => {
    setFilterRules([]);
    setGlobalFilter('');
    setDebouncedGlobalFilter('');
    setColumnFilters([]);
    table.setPageIndex(0);
  };

  // Quick preset shortcuts as requested by user
  const applyPresetProfileA = () => {
    setFilterRules([
      {
        id: `rule-${Date.now()}-1`,
        field: 'profile',
        operator: 'contains',
        value: 'A',
        enabled: true,
      },
    ]);
    setFilterMatchMode('and');
    setIsFilterEnabled(true);
    setIsFilterPanelOpen(true);
  };

  const applyPresetIp1010 = () => {
    setFilterRules([
      {
        id: `rule-${Date.now()}-1`,
        field: 'remoteAddress',
        operator: 'contains',
        value: '10.10.',
        enabled: true,
      },
    ]);
    setFilterMatchMode('and');
    setIsFilterEnabled(true);
    setIsFilterPanelOpen(true);
  };

  const applyPresetMultiFilter = () => {
    setFilterRules([
      {
        id: `rule-${Date.now()}-1`,
        field: 'profile',
        operator: 'contains',
        value: 'A',
        enabled: true,
      },
      {
        id: `rule-${Date.now()}-2`,
        field: 'remoteAddress',
        operator: 'contains',
        value: '10.123',
        enabled: true,
      },
      {
        id: `rule-${Date.now()}-3`,
        field: 'service',
        operator: 'contains',
        value: 'PPPOE',
        enabled: true,
      },
    ]);
    setFilterMatchMode('and');
    setIsFilterEnabled(true);
    setIsFilterPanelOpen(true);
  };

  // Context Menu State
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    isOpen: boolean;
    row: TData | null;
  }>({ x: 0, y: 0, isOpen: false, row: null });

  // Debounce global filter
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedGlobalFilter(globalFilter);
    }, 200);
    return () => clearTimeout(timer);
  }, [globalFilter]);

  // Persist column visibility
  useEffect(() => {
    localStorage.setItem(`pppoe_tbl_col_${tableId}`, JSON.stringify(columnVisibility));
  }, [columnVisibility, tableId]);

  // Persist column order
  useEffect(() => {
    if (columnOrder.length > 0) {
      localStorage.setItem(`pppoe_tbl_order_${tableId}`, JSON.stringify(columnOrder));
    }
  }, [columnOrder, tableId]);

  // Move column left or right programmatically
  const moveColumn = (colId: string, direction: 'left' | 'right') => {
    const leafCols = table.getAllLeafColumns().map((c) => c.id);
    const current = columnOrder.length > 0 ? [...columnOrder] : leafCols;
    const idx = current.indexOf(colId);
    if (idx === -1) return;
    const targetIdx = direction === 'left' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= current.length) return;
    const nextOrder = [...current];
    const [moved] = nextOrder.splice(idx, 1);
    nextOrder.splice(targetIdx, 0, moved);
    setColumnOrder(nextOrder);
  };

  // Reset column order to original default
  const resetColumnOrder = () => {
    localStorage.removeItem(`pppoe_tbl_order_${tableId}`);
    setColumnOrder([]);
  };

  // Drop column handler for header drag-and-drop
  const handleColumnDrop = (targetColId: string) => {
    if (!draggedColId || draggedColId === targetColId) {
      setDraggedColId(null);
      setDragOverColId(null);
      setDropSide(null);
      return;
    }
    const leafCols = table.getAllLeafColumns().map((c) => c.id);
    const current = columnOrder.length > 0 ? [...columnOrder] : leafCols;
    const fromIdx = current.indexOf(draggedColId);
    if (fromIdx === -1) return;

    const nextOrder = [...current];
    nextOrder.splice(fromIdx, 1);

    let toIdx = nextOrder.indexOf(targetColId);
    if (toIdx === -1) {
      toIdx = nextOrder.length;
    } else if (dropSide === 'right') {
      toIdx += 1;
    }

    nextOrder.splice(toIdx, 0, draggedColId);
    setColumnOrder(nextOrder);
    setDraggedColId(null);
    setDragOverColId(null);
    setDropSide(null);
  };

  // Handle Ctrl+A for selecting all visible rows
  const tableContainerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
        const activeTag = (document.activeElement?.tagName || '').toLowerCase();
        if (activeTag === 'input' || activeTag === 'textarea') return;
        e.preventDefault();
        const allSelected: RowSelectionState = {};
        table.getRowModel().rows.forEach((r) => {
          allSelected[r.id] = true;
        });
        setRowSelection(allSelected);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Safe RouterContext access if within RouterProvider
  let routerCtx: any = null;
  try {
    routerCtx = useRouterContext();
  } catch {}

  const table = useReactTable({
    data: winboxFilteredData,
    columns,
    state: {
      sorting,
      globalFilter: debouncedGlobalFilter,
      columnFilters,
      columnVisibility,
      columnOrder,
      rowSelection,
    },
    enableRowSelection: true,
    getRowId,
    globalFilterFn: comprehensiveGlobalFilterFn,
    onSortingChange: setSorting,
    onGlobalFilterChange: setDebouncedGlobalFilter,
    onColumnFiltersChange: setColumnFilters,
    onColumnVisibilityChange: setColumnVisibility,
    onColumnOrderChange: setColumnOrder,
    onRowSelectionChange: setRowSelection,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    autoResetPageIndex: false,
    initialState: {
      pagination: {
        pageSize: 50,
      },
    },
  });

  // CRITICAL: Reset pagination to page 1 whenever search query, column filters, or winbox filter changes
  useEffect(() => {
    table.setPageIndex(0);
  }, [debouncedGlobalFilter, columnFilters, winboxFilteredData]);

  // Keep page size synced
  useEffect(() => {
    table.setPageSize(pageSize);
  }, [pageSize, table]);

  // Sync selected rows to parent callback
  useEffect(() => {
    if (onSelectionChange) {
      const selected = table.getSelectedRowModel().rows.map((r) => r.original);
      onSelectionChange(selected);
    }
  }, [rowSelection, data, onSelectionChange]);

  // Shift-click range selection helper
  const lastSelectedRowIndex = useRef<number | null>(null);
  const handleRowCheckboxClick = (e: React.MouseEvent, rowIndex: number, rowId: string) => {
    e.stopPropagation();
    if (e.shiftKey && lastSelectedRowIndex.current !== null) {
      const rows = table.getRowModel().rows;
      const start = Math.min(lastSelectedRowIndex.current, rowIndex);
      const end = Math.max(lastSelectedRowIndex.current, rowIndex);
      const newSelection = { ...rowSelection };
      for (let i = start; i <= end; i++) {
        newSelection[rows[i].id] = true;
      }
      setRowSelection(newSelection);
    } else {
      lastSelectedRowIndex.current = rowIndex;
      setRowSelection((prev) => ({
        ...prev,
        [rowId]: !prev[rowId],
      }));
    }
  };

  // Right-click context menu
  const handleContextMenu = (e: React.MouseEvent, row: TData) => {
    if (!getContextMenuItems) return;
    e.preventDefault();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      isOpen: true,
      row,
    });
  };

  // Export filtered data to CSV
  const handleExportCSV = () => {
    const rows = table.getFilteredRowModel().rows;
    if (rows.length === 0) return;

    const visibleCols = table.getVisibleLeafColumns().filter((c) => c.id !== 'select' && c.id !== 'actions');
    const headers = visibleCols.map((c) => (typeof c.columnDef.header === 'string' ? c.columnDef.header : c.id));

    const csvRows: string[] = [headers.join(',')];

    rows.forEach((r) => {
      const rowData = visibleCols.map((c) => {
        const val = r.getValue(c.id);
        const str = val === null || val === undefined ? '' : String(val);
        return `"${str.replace(/"/g, '""')}"`;
      });
      csvRows.push(rowData.join(','));
    });

    const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${tableId}_export_${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const selectedCount = Object.keys(rowSelection).filter((k) => rowSelection[k]).length;
  const filteredCount = table.getFilteredRowModel().rows.length;
  const totalCount = data.length;

  return (
    <div className="flex flex-col h-full space-y-3" ref={tableContainerRef}>
      {/* Table Toolbar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
        <div className="flex flex-1 items-center gap-2">
          {/* Search Bar */}
          <div className="relative flex-1 max-w-md">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-zinc-500" />
            <input
              type="text"
              value={globalFilter}
              onChange={(e) => {
                setGlobalFilter(e.target.value);
                table.setPageIndex(0);
              }}
              placeholder={searchPlaceholder}
              className="w-full pl-9 pr-18 py-1.5 text-xs bg-white dark:bg-zinc-800 border border-slate-300 dark:border-zinc-700 rounded-lg text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:outline-hidden focus:ring-1 focus:ring-sky-500 transition-colors"
            />
            {globalFilter && (
              <div className="absolute right-2.5 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                <span
                  className="text-[10px] font-mono px-1.5 py-0.2 rounded-xs bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300 font-semibold"
                  title="Jumlah data yang cocok dari keseluruhan data"
                >
                  {filteredCount}/{totalCount}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setGlobalFilter('');
                    setDebouncedGlobalFilter('');
                    table.setPageIndex(0);
                  }}
                  className="p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
                  title="Bersihkan pencarian"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>

          {/* Column Visibility Menu */}
          <div className="relative">
            <button
              onClick={() => setIsColumnPickerOpen(!isColumnPickerOpen)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-zinc-200 bg-white dark:bg-zinc-800 border border-slate-300 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-700 rounded-lg transition-colors"
              title="Pilih Kolom"
            >
              <Columns className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Kolom</span>
            </button>

            {isColumnPickerOpen && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setIsColumnPickerOpen(false)} />
                <div className="absolute left-0 mt-1.5 z-40 w-64 p-2.5 bg-white dark:bg-zinc-900 rounded-xl shadow-2xl border border-slate-200 dark:border-zinc-800 text-xs animate-in fade-in zoom-in-95">
                  <div className="flex items-center justify-between font-semibold text-slate-800 dark:text-zinc-200 pb-1.5 mb-1.5 border-b border-slate-100 dark:border-zinc-800">
                    <span>Atur & Urutan Kolom</span>
                    <button
                      type="button"
                      onClick={resetColumnOrder}
                      className="flex items-center gap-1 text-[10px] text-sky-600 dark:text-sky-400 hover:underline font-normal"
                      title="Kembalikan urutan default"
                    >
                      <RotateCcw className="w-2.5 h-2.5" />
                      <span>Reset</span>
                    </button>
                  </div>
                  <p className="text-[10px] text-slate-400 dark:text-zinc-500 mb-2 leading-tight">
                    Centang untuk tampilkan. Tarik header tabel atau gunakan tombol panah untuk memindahkan posisi.
                  </p>
                  <div className="max-h-60 overflow-y-auto space-y-1 pr-1">
                    {/* All leaf columns (not just visible ones) so hidden columns can be re-enabled */}
                    {table.getAllLeafColumns().map((column) => {
                      if (column.id === 'select' || column.id === 'actions') return null;
                      const headerName = typeof column.columnDef.header === 'string' ? column.columnDef.header : column.id;
                      return (
                        <div
                          key={column.id}
                          className={`flex items-center justify-between px-2 py-1 rounded-md hover:bg-slate-100 dark:hover:bg-zinc-800/80 ${
                            column.getIsVisible() ? 'text-slate-700 dark:text-zinc-300' : 'text-slate-400 dark:text-zinc-500'
                          }`}
                        >
                          <label className="flex items-center gap-2 cursor-pointer truncate flex-1 min-w-0 mr-2">
                            <input
                              type="checkbox"
                              checked={column.getIsVisible()}
                              onChange={column.getToggleVisibilityHandler()}
                              className="rounded-xs text-sky-600 focus:ring-sky-500 w-3.5 h-3.5"
                            />
                            <span className="truncate">{headerName}</span>
                          </label>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => moveColumn(column.id, 'left')}
                              className="p-1 text-slate-400 hover:text-sky-600 dark:hover:text-sky-400 rounded-md hover:bg-slate-200 dark:hover:bg-zinc-700"
                              title="Geser Kolom ke Kiri"
                            >
                              <ArrowLeft className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => moveColumn(column.id, 'right')}
                              className="p-1 text-slate-400 hover:text-sky-600 dark:hover:text-sky-400 rounded-md hover:bg-slate-200 dark:hover:bg-zinc-700"
                              title="Geser Kolom ke Kanan"
                            >
                              <ArrowRight className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            )}
          </div>

          {/* MikroTik Winbox Multi-Filter Button */}
          <button
            type="button"
            onClick={() => setIsFilterPanelOpen((prev) => !prev)}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-lg border transition-all cursor-pointer ${
              activeRules.length > 0 && isFilterEnabled
                ? 'bg-sky-50 dark:bg-sky-950/70 text-sky-700 dark:text-sky-300 border-sky-400 dark:border-sky-700 ring-2 ring-sky-500/20 shadow-xs'
                : isFilterPanelOpen
                ? 'bg-slate-100 dark:bg-zinc-700 text-slate-900 dark:text-white border-slate-300 dark:border-zinc-600'
                : 'bg-white dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 border-slate-300 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-700'
            }`}
            title="Buka / Tutup Panel Filter MikroTik Multi-Rule"
          >
            <Filter className={`w-3.5 h-3.5 ${activeRules.length > 0 && isFilterEnabled ? 'text-sky-600 dark:text-sky-400' : ''}`} />
            <span>Filter</span>
            {activeRules.length > 0 && isFilterEnabled && (
              <span className="px-1.5 py-0.2 rounded-full bg-sky-600 text-white text-[10px] font-bold">
                {activeRules.length}
              </span>
            )}
            {isFilterPanelOpen ? <ChevronUp className="w-3 h-3 opacity-60" /> : <ChevronDown className="w-3 h-3 opacity-60" />}
          </button>

          {/* Export CSV */}
          <button
            onClick={handleExportCSV}
            className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-zinc-200 bg-white dark:bg-zinc-800 border border-slate-300 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-700 rounded-lg transition-colors cursor-pointer"
            title="Ekspor data hasil filter ke CSV"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Ekspor CSV</span>
          </button>
        </div>

        {/* Custom Actions (e.g. Tambah, Bulk Actions) */}
        {topToolbarActions && <div className="flex items-center gap-2">{topToolbarActions}</div>}
      </div>

      {/* Scope banner if currently restricted to a single router */}
      {routerCtx && !routerCtx.isMultiRouter && routerCtx.routers.length > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-sky-50/70 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-900/60 text-xs">
          <div className="flex items-center gap-2 text-slate-700 dark:text-zinc-300">
            <span className="w-2 h-2 rounded-full bg-sky-500 shrink-0" />
            <span>
              Pencarian saat ini difokuskan pada router <strong>{routerCtx.selectedRouter?.name || routerCtx.selectedRouterId}</strong> ({totalCount} item).
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              routerCtx.setSelectedRouterId('all');
              table.setPageIndex(0);
            }}
            className="text-xs font-semibold text-sky-600 dark:text-sky-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
          >
            <span>Cari di Seluruh Router ({routerCtx.routers.length} router terdaftar) &rarr;</span>
          </button>
        </div>
      )}

      {/* MikroTik Winbox Multi-Filter Panel */}
      {isFilterPanelOpen && (
        <div className="bg-slate-50 dark:bg-zinc-900/90 border border-slate-300 dark:border-zinc-700/80 rounded-xl p-3 sm:p-4 space-y-3 shadow-md transition-all">
          {/* Panel Header */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-200 dark:border-zinc-800">
            <div className="flex items-center gap-2">
              <div className="p-1.5 rounded-lg bg-sky-500/10 text-sky-600 dark:text-sky-400">
                <Filter className="w-4 h-4" />
              </div>
              <div>
                <span className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <span>Filter MikroTik (Winbox Style)</span>
                  {activeRules.length > 0 && isFilterEnabled && (
                    <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300 font-mono font-semibold">
                      {activeRules.length} aturan aktif ({filteredCount} dari {totalCount} cocok)
                    </span>
                  )}
                </span>
                <p className="text-[10px] text-slate-500 dark:text-zinc-400">
                  Saring data berdasarkan beberapa kriteria kolom sekaligus (multi-filter AND / OR)
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              {/* Toggle Filter Active */}
              <label className="flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-zinc-300 select-none mr-1">
                <input
                  type="checkbox"
                  checked={isFilterEnabled}
                  onChange={(e) => setIsFilterEnabled(e.target.checked)}
                  className="rounded-xs text-sky-600 focus:ring-sky-500 w-3.5 h-3.5 cursor-pointer"
                />
                <span className="text-[11px] font-medium">Aktifkan Filter</span>
              </label>

              {/* Match Mode (AND / OR) */}
              <div className="inline-flex rounded-lg border border-slate-300 dark:border-zinc-700 p-0.5 bg-white dark:bg-zinc-800 text-[11px]">
                <button
                  type="button"
                  onClick={() => setFilterMatchMode('and')}
                  className={`px-2.5 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                    filterMatchMode === 'and'
                      ? 'bg-sky-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                  title="Semua aturan harus cocok (AND)"
                >
                  Semua Cocok (AND)
                </button>
                <button
                  type="button"
                  onClick={() => setFilterMatchMode('or')}
                  className={`px-2.5 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                    filterMatchMode === 'or'
                      ? 'bg-sky-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                  title="Salah satu aturan cocok (OR)"
                >
                  Salah Satu (OR)
                </button>
              </div>

              {/* Add Rule Button */}
              <button
                type="button"
                onClick={() => addFilterRule()}
                className="flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-lg bg-sky-600 hover:bg-sky-500 text-white transition-colors cursor-pointer shadow-xs"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Tambah Aturan</span>
              </button>

              {/* Reset Button */}
              {filterRules.length > 0 && (
                <button
                  type="button"
                  onClick={clearAllFilters}
                  className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-600 dark:text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400 transition-colors cursor-pointer"
                  title="Hapus seluruh aturan filter"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}

              {/* Close Button */}
              <button
                type="button"
                onClick={() => setIsFilterPanelOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 rounded-md cursor-pointer"
                title="Tutup panel filter"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Rules List */}
          {filterRules.length === 0 ? (
            <div className="py-3 text-center border border-dashed border-slate-300 dark:border-zinc-800 rounded-lg bg-white/50 dark:bg-zinc-950/30">
              <p className="text-xs text-slate-500 dark:text-zinc-400 mb-1">
                Belum ada aturan filter yang ditambahkan.
              </p>
              <p className="text-[11px] text-slate-400 dark:text-zinc-500">
                Klik tombol <strong>+ Tambah Aturan</strong> di atas atau coba salah satu <strong>Contoh Cepat</strong> di bawah ini.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {filterRules.map((rule, idx) => (
                <div
                  key={rule.id}
                  className="flex flex-wrap items-center gap-2 p-2 bg-white dark:bg-zinc-800/90 rounded-lg border border-slate-200 dark:border-zinc-700/80 shadow-2xs text-xs"
                >
                  {/* Rule Index Badge */}
                  <span className="w-6 text-center text-[10px] font-mono font-bold text-slate-400 dark:text-zinc-500">
                    #{idx + 1}
                  </span>

                  {/* Field Select */}
                  <select
                    value={rule.field}
                    onChange={(e) => updateFilterRule(rule.id, { field: e.target.value })}
                    className="py-1 px-2 bg-slate-50 dark:bg-zinc-900 border border-slate-300 dark:border-zinc-700 rounded-md text-slate-800 dark:text-zinc-200 font-medium text-xs focus:ring-1 focus:ring-sky-500 cursor-pointer"
                  >
                    {filterFieldOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>

                  {/* Operator Select */}
                  <select
                    value={rule.operator}
                    onChange={(e) => updateFilterRule(rule.id, { operator: e.target.value as WinboxFilterOperator })}
                    className="py-1 px-2 bg-slate-50 dark:bg-zinc-900 border border-slate-300 dark:border-zinc-700 rounded-md text-slate-800 dark:text-zinc-200 text-xs focus:ring-1 focus:ring-sky-500 cursor-pointer"
                  >
                    <option value="contains">Mengandung (contains)</option>
                    <option value="does_not_contain">Tidak mengandung</option>
                    <option value="equals">Sama dengan (==)</option>
                    <option value="not_equals">Tidak sama dengan (!=)</option>
                    <option value="starts_with">Diawali dengan</option>
                    <option value="ends_with">Diakhiri dengan</option>
                    <option value="is_empty">Kosong (is empty)</option>
                    <option value="is_not_empty">Tidak kosong (is not empty)</option>
                  </select>

                  {/* Value Input */}
                  {rule.operator !== 'is_empty' && rule.operator !== 'is_not_empty' && (
                    <div className="relative flex-1 min-w-[140px]">
                      <input
                        type="text"
                        value={rule.value}
                        onChange={(e) => updateFilterRule(rule.id, { value: e.target.value })}
                        placeholder="Nilai yang dicari (contoh: A, 10.10., 10.123, PPPOE)..."
                        className="w-full py-1 pl-2.5 pr-7 bg-slate-50 dark:bg-zinc-900 border border-slate-300 dark:border-zinc-700 rounded-md text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 text-xs font-mono focus:ring-1 focus:ring-sky-500"
                      />
                      {rule.value && (
                        <button
                          type="button"
                          onClick={() => updateFilterRule(rule.id, { value: '' })}
                          className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
                          title="Kosongkan nilai"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  )}

                  {/* Enable/Disable Toggle */}
                  <button
                    type="button"
                    onClick={() => updateFilterRule(rule.id, { enabled: rule.enabled === false ? true : false })}
                    className={`px-2 py-1 rounded-md text-[10px] font-semibold transition-colors cursor-pointer ${
                      rule.enabled !== false
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-400 dark:text-zinc-500 border border-slate-200 dark:border-zinc-700 line-through'
                    }`}
                    title={rule.enabled !== false ? 'Klik untuk nonaktifkan aturan ini sementara' : 'Klik untuk aktifkan aturan'}
                  >
                    {rule.enabled !== false ? 'Aktif' : 'Mati'}
                  </button>

                  {/* Delete Rule Button */}
                  <button
                    type="button"
                    onClick={() => removeFilterRule(rule.id)}
                    className="p-1 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-md transition-colors cursor-pointer"
                    title="Hapus aturan ini"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Quick Preset Buttons (Contoh Cepat Sesuai Permintaan User) */}
          <div className="pt-2 border-t border-slate-200 dark:border-zinc-800 flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-[11px] font-semibold text-slate-500 dark:text-zinc-400 flex items-center gap-1 mr-1">
              <Sparkles className="w-3 h-3 text-amber-500" />
              <span>Contoh Cepat:</span>
            </span>
            <button
              type="button"
              onClick={applyPresetProfileA}
              className="px-2.5 py-1 rounded-md bg-white dark:bg-zinc-800 border border-slate-300 dark:border-zinc-700 hover:border-sky-500 hover:text-sky-600 dark:hover:text-sky-400 text-[11px] font-medium transition-colors cursor-pointer shadow-2xs"
            >
              Profile mengandung "A"
            </button>
            <button
              type="button"
              onClick={applyPresetIp1010}
              className="px-2.5 py-1 rounded-md bg-white dark:bg-zinc-800 border border-slate-300 dark:border-zinc-700 hover:border-sky-500 hover:text-sky-600 dark:hover:text-sky-400 text-[11px] font-medium transition-colors cursor-pointer shadow-2xs"
            >
              IP Address mengandung "10.10."
            </button>
            <button
              type="button"
              onClick={applyPresetMultiFilter}
              className="px-2.5 py-1 rounded-md bg-sky-50 dark:bg-sky-950/40 border border-sky-300 dark:border-sky-800 text-sky-700 dark:text-sky-300 hover:bg-sky-100 dark:hover:bg-sky-900/60 text-[11px] font-semibold transition-colors cursor-pointer shadow-2xs"
            >
              Multi Filter: Profile "A" + IP "10.123" + Service "PPPOE"
            </button>
          </div>
        </div>
      )}

      {/* Active Filter Chips Bar (Always visible when filters or search are active) */}
      {(activeRules.length > 0 || debouncedGlobalFilter) && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs">
          <span className="text-slate-400 dark:text-zinc-500 text-[11px] font-medium">
            Filter Aktif ({filterMatchMode.toUpperCase()}):
          </span>

          {debouncedGlobalFilter && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800 text-xs font-medium">
              <span>Cari: "{debouncedGlobalFilter}"</span>
              <button
                type="button"
                onClick={() => {
                  setGlobalFilter('');
                  setDebouncedGlobalFilter('');
                }}
                className="hover:text-sky-900 dark:hover:text-white cursor-pointer ml-0.5"
                title="Hapus pencarian teks"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          )}

          {activeRules.map((rule) => {
            const fieldOpt = filterFieldOptions.find((f) => f.id === rule.field);
            const fieldLabel = fieldOpt ? fieldOpt.label : rule.field;
            const opLabel =
              rule.operator === 'contains'
                ? 'mengandung'
                : rule.operator === 'does_not_contain'
                ? 'tidak mengandung'
                : rule.operator === 'equals'
                ? '=='
                : rule.operator === 'not_equals'
                ? '!='
                : rule.operator === 'starts_with'
                ? 'diawali'
                : rule.operator === 'ends_with'
                ? 'diakhiri'
                : rule.operator === 'is_empty'
                ? 'kosong'
                : 'terisi';
            return (
              <span
                key={rule.id}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-800 dark:text-zinc-200 border border-slate-300 dark:border-zinc-700 text-xs shadow-2xs"
              >
                <span className="font-semibold text-slate-900 dark:text-white">{fieldLabel}</span>
                <span className="text-slate-500 dark:text-zinc-400 text-[10px]">{opLabel}</span>
                {rule.operator !== 'is_empty' && rule.operator !== 'is_not_empty' && (
                  <span className="font-mono text-sky-600 dark:text-sky-400 font-bold">"{rule.value}"</span>
                )}
                <button
                  type="button"
                  onClick={() => removeFilterRule(rule.id)}
                  className="hover:text-rose-500 dark:hover:text-rose-400 ml-0.5 cursor-pointer"
                  title="Hapus filter ini"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            );
          })}

          <span className="text-[11px] font-mono text-slate-500 dark:text-zinc-400 ml-1">
            ({filteredCount} dari {totalCount} ditampilkan)
          </span>

          <button
            type="button"
            onClick={clearAllFilters}
            className="text-[11px] text-sky-600 dark:text-sky-400 hover:underline font-semibold ml-1 cursor-pointer"
          >
            Reset Semua
          </button>
        </div>
      )}

      {/* Table Container (Winbox / RouterOS Styling) */}
      <div className="flex-1 bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl overflow-hidden shadow-xs flex flex-col relative">
        {/* Loading Progress Indicator */}
        {loading && (
          <div className="h-1 w-full bg-sky-100/40 dark:bg-zinc-800 overflow-hidden absolute top-0 left-0 right-0 z-30">
            <div className="h-full bg-gradient-to-r from-sky-500 via-indigo-500 to-sky-400 animate-progress-indeterminate" />
          </div>
        )}
        <div className="flex-1 overflow-x-auto overflow-y-auto min-h-[320px] max-h-[calc(100dvh-270px)]">
          <table className="w-full text-left border-collapse text-xs">
            {/* Sticky Header */}
            <thead className="sticky top-0 z-20 bg-slate-100 dark:bg-zinc-800 text-slate-800 dark:text-zinc-100 select-none border-b border-slate-200 dark:border-zinc-700 shadow-2xs">
              {table.getHeaderGroups().map((headerGroup) => (
                <tr key={headerGroup.id}>
                  {headerGroup.headers.map((header) => {
                    const isSorted = header.column.getIsSorted();
                    const isDraggable = header.column.id !== 'select' && header.column.id !== 'actions';
                    const isDropTarget = dragOverColId === header.column.id && draggedColId !== header.column.id;

                    return (
                      <th
                        key={header.id}
                        colSpan={header.colSpan}
                        style={{ width: header.getSize() !== 150 ? header.getSize() : undefined }}
                        draggable={isDraggable}
                        onDragStart={(e) => {
                          if (!isDraggable) return;
                          e.dataTransfer.setData('text/plain', header.column.id);
                          e.dataTransfer.effectAllowed = 'move';
                          setDraggedColId(header.column.id);
                        }}
                        onDragOver={(e) => {
                          if (!isDraggable || !draggedColId || draggedColId === header.column.id) return;
                          e.preventDefault();
                          const rect = e.currentTarget.getBoundingClientRect();
                          const midpoint = rect.left + rect.width / 2;
                          const side = e.clientX < midpoint ? 'left' : 'right';
                          setDragOverColId(header.column.id);
                          setDropSide(side);
                        }}
                        onDragLeave={() => {
                          if (dragOverColId === header.column.id) {
                            setDragOverColId(null);
                            setDropSide(null);
                          }
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          handleColumnDrop(header.column.id);
                        }}
                        onDragEnd={() => {
                          setDraggedColId(null);
                          setDragOverColId(null);
                          setDropSide(null);
                        }}
                        className={`py-2 px-2.5 font-semibold whitespace-nowrap text-xs border-r border-slate-200 dark:border-zinc-700 last:border-r-0 transition-all select-none relative ${
                          isDraggable ? 'cursor-grab active:cursor-grabbing' : ''
                        } ${
                          isDropTarget
                            ? dropSide === 'left'
                              ? 'border-l-3 border-l-sky-500 bg-sky-100/60 dark:bg-sky-950/70 text-sky-900 dark:text-sky-200'
                              : 'border-r-3 border-r-sky-500 bg-sky-100/60 dark:bg-sky-950/70 text-sky-900 dark:text-sky-200'
                            : draggedColId === header.column.id
                            ? 'opacity-40 bg-slate-200 dark:bg-zinc-700'
                            : ''
                        }`}
                        title={isDraggable ? 'Tahan & geser untuk mengubah urutan kolom' : undefined}
                      >
                        {header.isPlaceholder ? null : (
                          <div className="flex items-center gap-1.5">
                            {isDraggable && (
                              <span
                                className="text-slate-400 dark:text-zinc-500 hover:text-sky-500 cursor-grab shrink-0"
                                title="Geser posisi kolom"
                              >
                                <GripVertical className="w-3 h-3" />
                              </span>
                            )}
                            <div
                              onClick={header.column.getToggleSortingHandler()}
                              className={`flex items-center gap-1.5 flex-1 min-w-0 ${
                                header.column.getCanSort() ? 'cursor-pointer hover:text-sky-600 dark:hover:text-sky-400' : ''
                              }`}
                            >
                              <span className="truncate">{flexRender(header.column.columnDef.header, header.getContext())}</span>
                              {header.column.getCanSort() && (
                                <span className="shrink-0 text-slate-400 dark:text-zinc-500">
                                  {isSorted === 'asc' ? (
                                    <ArrowUp className="w-3.5 h-3.5 text-sky-500 font-bold" />
                                  ) : isSorted === 'desc' ? (
                                    <ArrowDown className="w-3.5 h-3.5 text-sky-500 font-bold" />
                                  ) : (
                                    <ArrowUpDown className="w-3 h-3 opacity-40 hover:opacity-100" />
                                  )}
                                </span>
                              )}
                            </div>
                          </div>
                        )}
                      </th>
                    );
                  })}
                </tr>
              ))}
            </thead>

            {/* Table Body */}
            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 font-mono text-[11px] sm:text-xs">
              {table.getRowModel().rows.length === 0 ? (
                <tr>
                  <td colSpan={columns.length} className="py-12 text-center text-slate-500 dark:text-zinc-400 font-sans">
                    {debouncedGlobalFilter ? (
                      <div className="flex flex-col items-center justify-center gap-2 max-w-md mx-auto px-4">
                        <Search className="w-8 h-8 text-slate-300 dark:text-zinc-600 mb-1" />
                        <p className="font-semibold text-slate-800 dark:text-zinc-200 text-sm">
                          Tidak ada data yang cocok dengan "{debouncedGlobalFilter}"
                        </p>
                        <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
                          Pencarian telah memeriksa seluruh {totalCount} data (mencakup semua halaman, kolom terlihat, kolom tersembunyi, IP, komentar, profile, dan router).
                          {routerCtx && !routerCtx.isMultiRouter && (
                            <span> Saat ini dibatasi pada router <strong>{routerCtx.selectedRouter?.name || routerCtx.selectedRouterId}</strong>.</span>
                          )}
                        </p>
                        <div className="flex flex-wrap items-center justify-center gap-2 mt-2">
                          <button
                            type="button"
                            onClick={() => {
                              setGlobalFilter('');
                              setDebouncedGlobalFilter('');
                              table.setPageIndex(0);
                            }}
                            className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 border border-slate-300 dark:border-zinc-700 rounded-lg transition-colors"
                          >
                            Reset Pencarian ({totalCount} total data)
                          </button>
                          {routerCtx && !routerCtx.isMultiRouter && (
                            <button
                              type="button"
                              onClick={() => {
                                routerCtx.setSelectedRouterId('all');
                                table.setPageIndex(0);
                              }}
                              className="px-3 py-1.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-500 rounded-lg shadow-2xs transition-colors"
                            >
                              Cari di Semua Router ({routerCtx.routers.length})
                            </button>
                          )}
                        </div>
                      </div>
                    ) : (
                      emptyMessage
                    )}
                  </td>
                </tr>
              ) : (
                table.getRowModel().rows.map((row, index) => {
                  const isSelected = row.getIsSelected();
                  const isDisabled = isRowDisabled ? isRowDisabled(row.original) : false;
                  const isDynamic = isRowDynamic ? isRowDynamic(row.original) : false;

                  return (
                    <tr
                      key={row.id}
                      onClick={() => onRowClick && onRowClick(row.original)}
                      onDoubleClick={() => onRowDoubleClick && onRowDoubleClick(row.original)}
                      onContextMenu={(e) => handleContextMenu(e, row.original)}
                      className={`transition-colors cursor-pointer select-none ${
                        isSelected
                          ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-900 dark:text-sky-100 font-medium'
                          : isDisabled
                          ? 'bg-slate-50/70 dark:bg-zinc-900/40 text-slate-400 dark:text-zinc-500 italic'
                          : 'hover:bg-slate-50 dark:hover:bg-zinc-800/60 text-slate-800 dark:text-zinc-200'
                      }`}
                    >
                      {row.getVisibleCells().map((cell) => (
                        <td
                          key={cell.id}
                          className="py-1.5 px-3 border-r border-slate-100 dark:border-zinc-800/70 last:border-r-0 whitespace-nowrap tabular-nums"
                        >
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </td>
                      ))}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Winbox-style Status Footer & Pagination */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-2.5 px-4 py-2 bg-slate-50 dark:bg-zinc-900 border-t border-slate-200 dark:border-zinc-800 text-xs text-slate-700 dark:text-zinc-400 select-none">
          {/* Winbox Stats string: "X dari Y item, Z terpilih" */}
          <div className="flex items-center gap-3">
            <span className="font-medium text-slate-700 dark:text-zinc-300">
              <strong className="text-slate-900 dark:text-white">{filteredCount}</strong> dari{' '}
              <strong className="text-slate-900 dark:text-white">{totalCount}</strong> item
              {debouncedGlobalFilter && (
                <span className="text-sky-600 dark:text-sky-400 ml-1 font-semibold">
                  (terfilter dari seluruh data)
                </span>
              )}
              {selectedCount > 0 && (
                <span className="text-sky-600 dark:text-sky-400 ml-1">
                  (<strong>{selectedCount}</strong> terpilih)
                </span>
              )}
            </span>

            {/* Select All shortcut prompt */}
            <span className="hidden md:inline text-[11px] text-slate-400 dark:text-zinc-500">
              · Ctrl+A untuk pilih semua
            </span>
          </div>

          {/* Pagination Controls */}
          <div className="flex items-center gap-3">
            {/* Page Size Selector */}
            <div className="flex items-center gap-1.5">
              <span>Baris:</span>
              <select
                value={pageSize}
                onChange={(e) => setPageSize(Number(e.target.value))}
                className="py-1 px-2 text-xs bg-white dark:bg-zinc-800 border border-slate-300 dark:border-zinc-700 rounded-md text-slate-800 dark:text-zinc-200 focus:outline-hidden"
              >
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
                <option value={1000}>Semua</option>
              </select>
            </div>

            {/* Page Navigation */}
            <div className="flex items-center gap-1">
              <button
                onClick={() => table.setPageIndex(0)}
                disabled={!table.getCanPreviousPage()}
                className="p-1 rounded-md hover:bg-slate-200 dark:hover:bg-zinc-800 disabled:opacity-30 disabled:cursor-not-allowed"
                title="Halaman Pertama"
              >
                <ChevronsLeft className="w-4 h-4" />
              </button>
              <button
                onClick={() => table.previousPage()}
                disabled={!table.getCanPreviousPage()}
                className="p-1 rounded-md hover:bg-slate-200 dark:hover:bg-zinc-800 disabled:opacity-30 disabled:cursor-not-allowed"
                title="Halaman Sebelumnya"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>

              <span className="px-2 text-xs tabular-nums text-slate-700 dark:text-zinc-300">
                {table.getState().pagination.pageIndex + 1} / {table.getPageCount() || 1}
              </span>

              <button
                onClick={() => table.nextPage()}
                disabled={!table.getCanNextPage()}
                className="p-1 rounded-md hover:bg-slate-200 dark:hover:bg-zinc-800 disabled:opacity-30 disabled:cursor-not-allowed"
                title="Halaman Berikutnya"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
              <button
                onClick={() => table.setPageIndex(table.getPageCount() - 1)}
                disabled={!table.getCanNextPage()}
                className="p-1 rounded-md hover:bg-slate-200 dark:hover:bg-zinc-800 disabled:opacity-30 disabled:cursor-not-allowed"
                title="Halaman Terakhir"
              >
                <ChevronsRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Right-click Context Menu */}
      {getContextMenuItems && contextMenu.row && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          isOpen={contextMenu.isOpen}
          onClose={() => setContextMenu((prev) => ({ ...prev, isOpen: false, row: null }))}
          items={getContextMenuItems(contextMenu.row)}
        />
      )}
    </div>
  );
}
