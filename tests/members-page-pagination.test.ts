import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const membersPage = readFileSync(new URL('../app/c/[church_slug]/admin/(authenticated)/members/page.tsx', import.meta.url), 'utf8');
const membersList = readFileSync(new URL('../components/PaginatedMembersList.tsx', import.meta.url), 'utf8');

test('members page fetches the full tenant-filtered roster across Supabase pages', () => {
  assert.match(membersPage, /fetchAllSupabasePages/);
  assert.match(membersPage, /\.eq\('church_id', church\.id\)/);
  assert.match(membersPage, /\.order\('created_at', \{ ascending: false \}\)[\s\S]*?\.order\('id', \{ ascending: true \}\)[\s\S]*?\.range\(from, to\)/);
  assert.doesNotMatch(membersPage, /\.limit\(200\)/);
});

test('members list tells pastors how many are loaded and how many remain visible', () => {
  assert.match(membersList, /Showing \{visibleMembers\.length\.toLocaleString\(\)\} of \{members\.length\.toLocaleString\(\)\} members/);
  assert.match(membersList, /See More Members \(\{members\.length - visibleCount\} remaining\)/);
  assert.match(membersList, /setVisibleCount\(prev => prev \+ 50\)/);
  assert.match(membersList, /setVisibleCount\(members\.length\)/);
  assert.match(membersList, /Show All \{members\.length\.toLocaleString\(\)\} Members/);
});
