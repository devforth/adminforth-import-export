<template>
  <div
    :class="[
      'flex items-center gap-2 cursor-pointer',
      checkProgress ? 'opacity-50 pointer-events-none' : ''
    ]">
    <IconUpload class="w-4 h-4 text-lightInputIconColor dark:text-darkInputIconColor" aria-hidden="true" />
    {{ fileFormat === 'xlsx' ? $t('Import from Excel') : $t('Import from CSV') }}
  </div>

  <Dialog ref="confirmDialog" class="w-full max-w-xl" :header="t('Import Confirmation')" :buttons="computedButtons">
    <div v-if="importStats" class="space-y-2">
      <template v-if="importStats.existingCount > 0 && importStats.newCount > 0">
        <p>{{ $t('Are you sure you want to continue?') }}</p>
        <p>{{ $t('You are importing {count} records:', { count: importStats.total }) }}</p>
        <ul class="list-disc ps-5 space-y-1">
          <li>{{ $t('{count} existing records will be replaced (old records will be lost)', { count: importStats.existingCount }) }}</li>
          <li>{{ $t('{count} new records will be added', { count: importStats.newCount }) }}</li>
        </ul>
        <p>{{ $t('What would you like to do?') }}</p>
      </template>

      <template v-if="importStats.existingCount === 0 && importStats.newCount > 0">
        <p>{{ $t('Are you sure you want to import the new records?') }}</p>
        <p>{{ $t('You are about to import {count} new records.', { count: importStats.newCount }) }}</p>
        <p>{{ $t('Would you like to proceed?') }}</p>
      </template>

      <template v-if="importStats.existingCount > 0 && importStats.newCount === 0">
        <p>{{ $t('Warning! All {count} records already exist in the system.', { count: importStats.existingCount }) }}</p>
        <p>{{ $t('Importing these will replace the existing records, which cannot be undone.') }}</p>
        <p>{{ $t('Would you like to proceed?') }}</p>
      </template>
    </div>
  </Dialog>

  <!-- declared after the dialog so the progress overlay stays above it -->
  <Modal v-model:open="checkProgress" :closeByClickOutside="false" :closeByEsc="false">
    <div class="flex items-center gap-3 px-5 py-4 text-sm">
      <Spinner class="w-5 h-5" />
      {{ $t('Checking data...') }}
    </div>
  </Modal>
  <Modal v-model:open="importProgress" :closeByClickOutside="false" :closeByEsc="false">
    <div class="flex items-center gap-3 px-5 py-4 text-sm">
      <Spinner class="w-5 h-5" />
      {{ $t('Importing...') }}
    </div>
  </Modal>
</template>

<script setup lang="ts">
import { ref, Ref, computed, watch } from 'vue';
import { callAdminForthApi } from '@/utils';
import adminforth from '@/adminforth';
import Papa from 'papaparse';
import type { Cell, Row, Worksheet } from 'exceljs';
import { Dialog, Modal, Spinner } from '@/afcl';
import { IconUpload } from '@iconify-prerendered/vue-lucide';
import { useI18n } from 'vue-i18n';
import { unescapeFormula } from './csvFormulas';


const { t } = useI18n();
defineExpose({
  click,
});

const importProgress: Ref<boolean> = ref(false);
const checkProgress: Ref<boolean> = ref(false);
const confirmDialog = ref(null);
const importStats = ref<any>(null);
// express.json() refuses a body over 100 KB by default, so a bigger file is sent in parts
const MAX_PART_BYTES = 80_000;
let pendingParts: Record<string, unknown[]>[] = [];
const props = defineProps({
  meta: Object,
  record: Object,
  updateList: Function,
});
const fileFormat = props.meta?.fileFormat === 'xlsx' ? 'xlsx' : 'csv';
// secondary actions first, the main (or destructive) action is the rightmost button
const computedButtons = computed(() => {
  if (!importStats.value) return [];
  const { existingCount, newCount } = importStats.value;

  const buttons = [
    { label: t('Cancel'), options: { variant: 'secondary' }, onclick: (dialog) => dialog.hide() },
    { label: t('Import New Only'), options: { variant: 'secondary' }, onclick: (dialog) => { confirmImportNewOnly(dialog) }, visible: existingCount > 0 && newCount > 0 },
    { label: t('⚠️ Import All — Replace & Overwrite'), options: { variant: 'danger' }, onclick: (dialog) => { confirmImport(dialog) }, visible: existingCount > 0 && newCount > 0 },
    { label: t('⚠️ Replace Existing Records'), options: { variant: 'danger' }, onclick: (dialog) => { confirmImport(dialog) }, visible: existingCount > 0 && newCount === 0 },
    { label: t('Import Records'), onclick: (dialog) => { confirmImportNewOnly(dialog) }, visible: existingCount === 0 && newCount > 0 },
  ];

  return buttons.filter(button => button.visible !== false);
});
async function confirmImport(dialog) {
  await postData();
  dialog.hide();
}

// adds up the answers to all parts and stops at the first part the server did not accept
async function sendParts(path: string) {
  const sum = { ok: true, total: 0, existingCount: 0, newCount: 0, importedCount: 0, updatedCount: 0, errors: [] as string[] };
  for (const data of pendingParts) {
    const resp = await callAdminForthApi({
      path: `/plugin/${props.meta.pluginInstanceId}/${path}`,
      method: 'POST',
      body: { data },
      silentError: true,
    });
    if (!resp?.ok) {
      const errors = resp?.errors ?? [resp?.error ?? t('The server did not accept the data. Check the connection, or the request size limit of the server if a row is very long.')];
      return { ...sum, ok: false, errors: [...errors, ...sum.errors] };
    }
    sum.total += resp.total || 0;
    sum.existingCount += resp.existingCount || 0;
    sum.newCount += resp.newCount || 0;
    sum.importedCount += resp.importedCount || 0;
    sum.updatedCount += resp.updatedCount || 0;
    sum.errors.push(...(resp.errors ?? []));
  }
  return sum;
}

async function confirmImportNewOnly(dialog) {
  await postDataNewOnly();
  dialog.hide();
}

// an inline list passes its own reload function
function refreshList() {
  props.updateList ? props.updateList() : adminforth.list.refresh();
}

async function postData() {
  importProgress.value = true;
  const resp = await sendParts('import-csv');

  importProgress.value = false;

  if (resp.importedCount > 0 || resp.updatedCount > 0) {
    refreshList();
  }
  adminforth.alert({
    message: [
      t('Imported {count} records.', { count: resp.importedCount || 0 }),
      t('Updated {count} records.', { count: resp.updatedCount || 0 }),
      resp.errors?.length ? t('First error: {error}', { error: resp.errors[0] }) : '',
    ].join(' '),
    variant: resp.errors?.length ? (
      resp.importedCount || resp.updatedCount ? 'warning' : 'danger'
    ) : 'success'
  });

  adminforth.list.closeThreeDotsDropdown();
}

async function postDataNewOnly() {
  importProgress.value = true;
  const resp = await sendParts('import-csv-new-only');

  importProgress.value = false;
  if (resp.importedCount > 0) {
    refreshList();
  }
  adminforth.alert({
    message: [
      t('Imported {count} records.', { count: resp.importedCount || 0 }),
      resp.errors?.length ? t('First error: {error}', { error: resp.errors[0] }) : '',
    ].join(' '),
    variant: resp.errors?.length ? 'warning' : 'success'
  });

  adminforth.list.closeThreeDotsDropdown();
}

function splitIntoParts(rows: Record<string, unknown>[]) {
  const columns = Object.keys(rows[0]);
  const encoder = new TextEncoder();
  const parts: Record<string, unknown[]>[] = [];
  let partBytes = Infinity;
  for (const row of rows) {
    const values = columns.map(column => row[column]);
    const rowBytes = encoder.encode(JSON.stringify(values)).length;
    if (partBytes + rowBytes > MAX_PART_BYTES) {
      parts.push(Object.fromEntries(columns.map(column => [column, []])));
      partBytes = 0;
    }
    partBytes += rowBytes;
    columns.forEach((column, i) => parts[parts.length - 1][column].push(values[i]));
  }
  return parts;
}

async function prepareImport(rows: Record<string, unknown>[], formatLabel: string) {
  if (rows.length === 0) {
    throw new Error(t('No data rows found in {format}', { format: formatLabel }));
  }

  pendingParts = splitIntoParts(rows);
  checkProgress.value = true;
  const stats = await sendParts('check-records');
  checkProgress.value = false;
  if (!stats.ok) {
    throw new Error(stats.errors[0]);
  }
  importStats.value = stats;
  confirmDialog.value?.open();
}

async function readCsvText(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const bom = `${bytes[0]},${bytes[1]}`;
  try {
    return new TextDecoder(bom === '255,254' ? 'utf-16le' : bom === '254,255' ? 'utf-16be' : 'utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(t('The file is not UTF-8. Save it as "CSV UTF-8" and try again.'));
  }
}

async function parseCsv(file: File) {
  const results = Papa.parse<Record<string, string>>(await readCsvText(file), {
    header: true,
    skipEmptyLines: true,
    // Do not enable dynamicTyping: values such as string IDs must remain strings.
    transform: unescapeFormula,
  });

  results.errors = results.errors.filter((e) => e.code !== 'UndetectableDelimiter');
  if (results.errors.length > 0) {
    const firstError = results.errors[0];
    const row = typeof firstError.row === 'number' ? firstError.row + 1 : '?';
    throw new Error(t('CSV parsing error at row {row}: {error}', { row, error: firstError.message || t('Unknown error') }));
  }

  await prepareImport(results.data, 'CSV');
}

// formula cells give their cached result, rich text and hyperlink cells their text, error cells like #N/A ''
function xlsxCellValue(cell: Cell): unknown {
  const value = cell.formula ? cell.result : cell.value;
  if (value === null || value === undefined || (typeof value === 'object' && 'error' in value)) {
    return '';
  }
  return typeof value === 'object' && !(value instanceof Date) ? cell.text : value;
}

// the first non-empty row names the columns, a cell missing in a data row becomes ''
function xlsxWorksheetRows(worksheet: Worksheet): Record<string, unknown>[] {
  const sheetRows: Row[] = [];
  worksheet.eachRow((row) => {
    sheetRows.push(row);
  });
  if (sheetRows.length === 0) {
    return [];
  }

  const [headerRow, ...dataRows] = sheetRows;
  const columns: [number, string][] = [];
  headerRow.eachCell((cell, columnNumber) => {
    columns.push([columnNumber, cell.text]);
  });
  return dataRows.map(row => Object.fromEntries(
    columns.map(([columnNumber, column]) => [column, xlsxCellValue(row.getCell(columnNumber))]),
  ));
}

async function parseXlsx(file: File) {
  // exceljs is a CommonJS bundle: its API is the default export of the dynamic import
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await file.arrayBuffer());
  if (workbook.worksheets.length === 0) {
    throw new Error(t('No worksheets found in Excel file'));
  }

  const allRows: Record<string, unknown>[] = [];
  let expectedColumns: string[] | undefined;
  for (const worksheet of workbook.worksheets) {
    const rows = xlsxWorksheetRows(worksheet);
    if (rows.length === 0) {
      continue;
    }
    const columns = Object.keys(rows[0]);
    if (expectedColumns && columns.join('\0') !== expectedColumns.join('\0')) {
      throw new Error(t("Worksheet '{name}' has different columns", { name: worksheet.name }));
    }
    expectedColumns = columns;
    rows.forEach(row => allRows.push(row));
  }
  await prepareImport(allRows, t('Excel file'));
}

async function importFile() {
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = fileFormat === 'xlsx' ? '.xlsx' : '.csv';
  fileInput.onchange = async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) {
      return;
    }
    try {
      const expectedExtension = `.${fileFormat}`;
      if (!file.name.toLowerCase().endsWith(expectedExtension)) {
        throw new Error(t('Unsupported file type. Select a {extension} file.', { extension: expectedExtension }));
      }
      if (fileFormat === 'xlsx') {
        await parseXlsx(file);
      } else {
        await parseCsv(file);
      }
    } catch (error) {
      adminforth.alert({
        message: error instanceof Error ? error.message : t('Failed to process import file'),
        variant: 'danger',
      });
    }
  };
  fileInput.click();
}


function click() {
  importFile();
}
</script>
