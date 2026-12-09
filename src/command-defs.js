import { SlashCommandBuilder, ChannelType } from 'discord.js';

// Definitions only: no side effects, no gateway, safe to import from the registration script.
export const COMMANDS = [
  new SlashCommandBuilder().setName('ask').setDescription('Ask the bot a question')
    .addStringOption((o) => o.setName('question').setDescription('What do you want to know?').setRequired(true).setMaxLength(1500)),

  new SlashCommandBuilder().setName('catchup').setDescription('Catch up on a channel since a date')
    .addChannelOption((o) => o.setName('channel').setDescription('Channel or thread (default: this one)')
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread))
    .addStringOption((o) => o.setName('since').setDescription('Like 3d, 12h, or 2026-12-01 (default 7d)').setMaxLength(40)),

  new SlashCommandBuilder().setName('remind').setDescription('Set a reminder in this channel')
    .addStringOption((o) => o.setName('when').setDescription('e.g. tomorrow 9am, tuesday 9 AM, in 2 hours').setRequired(true).setMaxLength(100))
    .addStringOption((o) => o.setName('what').setDescription('What to remind you about').setRequired(true).setMaxLength(500)),

  new SlashCommandBuilder().setName('reminders').setDescription('List your pending reminders'),

  new SlashCommandBuilder().setName('unremind').setDescription('Cancel a pending reminder')
    .addIntegerOption((o) => o.setName('id').setDescription('Reminder id (see /reminders)').setRequired(true).setMinValue(1)),

  new SlashCommandBuilder().setName('fact').setDescription('Manage facts the bot knows (set and delete: admins)')
    .addSubcommand((s) => s.setName('set').setDescription('Add or update a fact')
      .addStringOption((o) => o.setName('key').setDescription('Short name for the fact').setRequired(true).setMaxLength(100))
      .addStringOption((o) => o.setName('value').setDescription('The fact').setRequired(true).setMaxLength(1500))
      .addStringOption((o) => o.setName('scope').setDescription('Who can see it (default: whoever can read this channel)')
        .addChoices({ name: 'public', value: 'public' }, { name: 'mts', value: 'mts' }, { name: 'this channel only (exec)', value: 'private' })))
    .addSubcommand((s) => s.setName('list').setDescription('List facts'))
    .addSubcommand((s) => s.setName('delete').setDescription('Delete a fact')
      .addStringOption((o) => o.setName('key').setDescription('Fact key').setRequired(true).setMaxLength(100))),

  new SlashCommandBuilder().setName('forget').setDescription('Delete everything the bot remembers about you'),

  new SlashCommandBuilder().setName('bot').setDescription('Bot admin controls')
    .addSubcommand((s) => s.setName('status').setDescription('Indexer, briefing, usage and pause state'))
    .addSubcommand((s) => s.setName('usage').setDescription('Questions, tokens and estimated cost'))
    .addSubcommand((s) => s.setName('reset-limits').setDescription("Reset today's per-user question counts and token budget"))
    .addSubcommand((s) => s.setName('pause').setDescription('Pause answering'))
    .addSubcommand((s) => s.setName('resume').setDescription('Resume answering'))
    .addSubcommand((s) => s.setName('digest').setDescription('Set the weekly digest channel')
      .addChannelOption((o) => o.setName('channel').setDescription('Where to post the digest').setRequired(true)
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
    .addSubcommand((s) => s.setName('digest-off').setDescription('Turn the weekly digest off'))
    .addSubcommand((s) => s.setName('reindex').setDescription('Re-sweep all channels in the background'))
    .addSubcommand((s) => s.setName('briefing-refresh').setDescription('Rebuild the MTS briefing from scratch'))
    .addSubcommand((s) => s.setName('briefing-show').setDescription('Show the MTS briefing (MTS channels only)')),

].map((c) => c.toJSON());

