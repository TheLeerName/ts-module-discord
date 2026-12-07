import Module, { type DiscordClient } from "./index.js";
import { TaskController, type TaskControllerOptions, type Task } from "../../tasks.js";
import * as Discord from "discord.js";

export default class DiscordTaskController extends TaskController {
	/** @returns If `null`, channel wasn't found */
	fetchGuildChannel(guild: Discord.Guild, id: Discord.Snowflake, options?: Discord.BaseFetchOptions) {
		if (id && !options?.force) {
			const existing = guild.channels.cache.get(id);
			if (existing) return existing;
		}

		const route = Discord.Routes.channel(id);
		return this.queue(`GET ${route}`, async(signal) => {
			try {
				const data = await guild.client.rest.get(route, { signal });
				// @ts-ignore
				if (guild.id !== data.guild_id) throw new Discord.DiscordjsError(ErrorCodes.GuildChannelUnowned);
				// @ts-ignore
				return guild.channels._add(data, this.guild, { cache: options?.cache });
			}
			catch(e) {
				if (e instanceof Discord.DiscordAPIError && e.code === 10003) {
					return null;
				}
				throw e;
			}
		});
	}

	/** @returns If `null`, member wasn't found */
	fetchGuildMember(guild: Discord.Guild, options: Discord.UserResolvable | Discord.FetchMemberOptions) {
		// @ts-ignore
		const { user, cache, force } = options;
		const id = guild.client.users.resolveId(user ?? options);
		if (!force) {
			const existing = guild.members.cache.get(id);
			if (existing && !existing.partial) return existing;
		}

		const route = Discord.Routes.guildMember(guild.id, id);
		return this.queue(`GET ${route}`, async(signal) => {
			try {
				const data = await guild.client.rest.get(route, { signal });
				// @ts-ignore
				return guild.members._add(data, cache);
			}
			catch(e) {
				if (e instanceof Discord.DiscordAPIError && e.code === 10013) {
					return null;
				}
				throw e;
			}
		});
	}

	/** @returns If `null`, message wasn't found */
	async fetchMessage(channel: Discord.SendableChannels, options: Discord.MessageResolvable | Discord.FetchMessageOptions) {
		// @ts-ignore
		const { message, cache, force } = options;
		const id = channel.messages.resolveId(message ?? options);
		if (!force) {
			const existing = channel.messages.cache.get(message);
			if (existing && !existing.partial) return existing;
		}

		const route = Discord.Routes.channelMessage(channel.id, id);
		return this.queue(`GET ${route}`, async(signal) => {
			try {
				const data = await channel.client.rest.get(route, { signal });
				// @ts-ignore
				return channel.messages._add(data, cache);
			}
			catch(e) {
				if (e instanceof Discord.DiscordAPIError && e.code === 10008) {
					return null;
				}
				throw e;
			}
		});
	}

	registerDiscordCallbacks(client: DiscordClient) {
		client.rest.on("rateLimited", info => this.onRateLimited(info));
	}

	/** @param id **Must** contain hashed bucket, for example `"PUT /channels/123/messages"` */
	override async queue<Result>(id: string, func: (signal: AbortSignal) => Promise<Result>, prepend = false) {
		return super.queue<Result>(id, func, prepend);
	}

	constructor(options: TaskControllerOptions = {}) {
		options.parallel ??= true;
		options.maxConcurrent ??= 5;
		super(options);
	}

	protected rateLimitResets: Map<string, number> = new Map();
	protected onRateLimited(info: Discord.RateLimitData) {
		const resetAt = Date.now() + info.timeToReset;
		const route = info.global ? "__global__" : info.route;
		this.rateLimitResets.set(route, resetAt);

		Module.log.warn(`Rate limit hit!`, {args: {route, timeToResetMS: info.timeToReset}});
		this.processQueue();
	}
	protected override processQueue() {
		if (this.taskQueue.length < 1) {
			this.isProcessing = false;
			return;
		}

		const nextId = this.taskQueue[0];

		const globalResetTime = this.rateLimitResets.get("__global__");
		const resetTime = this.rateLimitResets.get(nextId) ?? globalResetTime;
		if (resetTime) {
			const now = Date.now();
			if (now < resetTime) {
				const waitTime = resetTime - now;
				Module.log.verbose(`Task queue paused`, {args: {id: nextId, waitTimeMS: waitTime}});

				setTimeout(() => this.processQueue(), waitTime);
				return;
			} else {
				this.rateLimitResets.delete(nextId);
				if (globalResetTime != null && globalResetTime != resetTime)
					this.rateLimitResets.delete("__global__");
			}
		}

		if (!this.parallel && this.isProcessing) return;
		if (this.parallel && this.activeTasks >= this.maxConcurrent) return;

		const id = this.taskQueue.shift()!;
		this.executeTask(id);
		this.processQueue();
	}
}