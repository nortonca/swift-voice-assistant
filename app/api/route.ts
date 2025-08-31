import Groq from "groq-sdk";
import { mcpManager } from "@/lib/mcp-manager";
import { headers } from "next/headers";
import { z } from "zod";
import { zfd } from "zod-form-data";
import { after } from "next/server";

const groq = new Groq();
// Initialize MCP once per module load
void mcpManager.initialize();

// Weather tool function
async function getCurrentWeather(location: string, unit: string = "fahrenheit") {
	try {
		// 1) Geocode the location to lat/lon using Open-Meteo Geocoding API
		const geoRes = await fetch(
			`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=1&language=en&format=json`
		);

		if (!geoRes.ok) {
			return JSON.stringify({ error: "Failed to resolve location" });
		}

		const geo = await geoRes.json();
		const place = geo?.results?.[0];
		if (!place) {
			return JSON.stringify({ error: "Location not found" });
		}

		const latitude = place.latitude;
		const longitude = place.longitude;

		// 2) Fetch current weather using Open-Meteo Forecast API
		const weatherRes = await fetch(
			`https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=temperature_2m,relative_humidity_2m,weather_code&temperature_unit=${unit === "celsius" ? "celsius" : "fahrenheit"}`
		);

		if (!weatherRes.ok) {
			return JSON.stringify({ error: "Weather data not available for this location" });
		}

		const weather = await weatherRes.json();
		const current = weather?.current;
		if (!current) {
			return JSON.stringify({ error: "Current weather unavailable" });
		}

		return JSON.stringify({
			location: [place.name, place.admin1, place.country].filter(Boolean).join(", "),
			temperature: Math.round(current.temperature_2m),
			condition: describeWeatherCode(current.weather_code),
			humidity: current.relative_humidity_2m,
			unit: unit === "celsius" ? "°C" : "°F",
		});
	} catch {
		return JSON.stringify({ error: "Failed to fetch weather data" });
	}
}

// Time tool function
async function getCurrentTime(timezone?: string) {
	try {
		const now = new Date();

		// If timezone is provided, use it; otherwise use local timezone
		const timeZone = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;

		const timeString = now.toLocaleString("en-US", {
			timeZone,
			weekday: "long",
			year: "numeric",
			month: "long",
			day: "numeric",
			hour: "numeric",
			minute: "2-digit",
			second: "2-digit",
			hour12: true
		});

		const isoString = now.toISOString();

		return JSON.stringify({
			current_time: timeString,
			timezone: timeZone,
			iso_timestamp: isoString,
			unix_timestamp: Math.floor(now.getTime() / 1000)
		});
	} catch (error) {
		return JSON.stringify({ error: "Failed to get current time" });
	}
}

function describeWeatherCode(code: number): string {
	switch (code) {
		case 0:
			return "Clear";
		case 1:
		case 2:
			return "Partly cloudy";
		case 3:
			return "Overcast";
		case 45:
		case 48:
			return "Fog";
		case 51:
		case 53:
		case 55:
			return "Drizzle";
		case 56:
		case 57:
			return "Freezing drizzle";
		case 61:
		case 63:
		case 65:
			return "Rain";
		case 66:
		case 67:
			return "Freezing rain";
		case 71:
		case 73:
		case 75:
			return "Snow";
		case 77:
			return "Snow grains";
		case 80:
		case 81:
		case 82:
			return "Rain showers";
		case 85:
		case 86:
			return "Snow showers";
		case 95:
			return "Thunderstorm";
		case 96:
		case 99:
			return "Thunderstorm with hail";
		default:
			return "Unknown";
	}
}

// Available tools
const availableTools = {
	getCurrentWeather,
	getCurrentTime
};

// Tool definitions for Groq API (built-in)
const builtinTools: Groq.Chat.Completions.ChatCompletionTool[] = [
	{
		type: "function",
		function: {
			name: "getCurrentWeather",
			description: "Get the current weather in a given location",
			parameters: {
				type: "object",
				properties: {
					location: {
						type: "string",
						description: "The city and state/country, e.g. San Francisco, CA or London, UK"
					},
					unit: {
						type: "string",
						enum: ["celsius", "fahrenheit"],
						description: "The unit of temperature to use. Defaults to fahrenheit."
					}
				},
				required: ["location"]
			}
		}
	},
	{
		type: "function",
		function: {
			name: "getCurrentTime",
			description: "Get the current time and date information",
			parameters: {
				type: "object",
				properties: {
					timezone: {
						type: "string",
						description: "The timezone to get time for, e.g. 'America/New_York', 'Europe/London'. If not provided, uses the system's local timezone."
					}
				},
				required: []
			}
		}
	}
];

// Dynamic MCP tools
let dynamicTools: Groq.Chat.Completions.ChatCompletionTool[] = [];
let dynamicAvailableTools: Record<string, (args: unknown) => Promise<unknown>> = {};

async function refreshMCPTools() {
	try {
		const mcpTools = mcpManager.getAllMCPTools();
		dynamicTools = mcpTools.map((t: any) => ({
			type: "function",
			function: {
				name: `${t.serverName}::${t.name}`,
				description: t.description || "MCP tool",
				parameters: t.inputSchema || { type: "object", properties: {} },
			},
		}));
		dynamicAvailableTools = {};
		for (const t of mcpTools) {
			const id = `${t.serverName}::${t.name}`;
			dynamicAvailableTools[id] = (args: unknown) => mcpManager.callMCPTool(id, args);
		}
		console.log(`🔄 MCP tools refreshed: ${mcpTools.length}`);
	} catch (err) {
		console.error("Failed to refresh MCP tools", err);
	}
}

function getAllTools() {
	return [...builtinTools, ...dynamicTools];
}

function getAllAvailableTools() {
	return { ...availableTools, ...dynamicAvailableTools } as Record<string, any>;
}

const schema = zfd.formData({
	input: z.union([zfd.text(), zfd.file()]),
	message: zfd.repeatableOfType(
		zfd.json(
			z.object({
				role: z.enum(["user", "assistant"]),
				content: z.string(),
			})
		)
	),
});

export async function POST(request: Request) {
	console.time("transcribe " + request.headers.get("x-vercel-id") || "local");

	const { data, success } = schema.safeParse(await request.formData());
	if (!success) return new Response("Invalid request", { status: 400 });

	const transcript = await getTranscript(data.input);
	if (!transcript) return new Response("Invalid audio", { status: 400 });

	console.timeEnd(
		"transcribe " + request.headers.get("x-vercel-id") || "local"
	);
	console.time(
		"text completion " + request.headers.get("x-vercel-id") || "local"
	);

	// Ensure MCP is initialized and tools are discovered before building messages
	await mcpManager.initialize();
	await refreshMCPTools();
	const allTools = getAllTools();
	const toolNamesList = allTools
		.map((t) => `- ${t.function.name}: ${t.function.description || ""}`)
		.join("\n");

	// Prepare messages for the initial completion
	const messages: Groq.Chat.Completions.ChatCompletionMessageParam[] = [
		{
			role: "system",
			content: `- You are Swift, a friendly and helpful voice assistant.
			- Respond briefly to the user's request, and do not provide unnecessary information.
			- If you don't understand the user's request, ask for clarification.
			- You have access to real-time information through tools like weather and current time, as well as MCP tools.
			- Use available tools when they can improve your answer. Available tools right now are:\n${toolNamesList}
			- Do not use markdown, emojis, or other formatting in your responses. Respond in a way easily spoken by text-to-speech software.
			- User location is ${await location()}.
			- The current time is ${await time()}.
			- Your large language model is Kimi K2 Instruct, created by Moonshot AI. It is hosted on Groq, an AI infrastructure company that builds fast inference technology.
			- Your text-to-speech model is Sonic Turbo, created and hosted by Cartesia, a company that builds fast and realistic speech synthesis technology.
			- You are built with Next.js and hosted on Vercel.`,
		},
		...data.message,
		{
			role: "user",
			content: transcript,
		},
	];

	await refreshMCPTools();

	const completion = await groq.chat.completions.create({
		model: "moonshotai/kimi-k2-instruct",
		messages,
		tools: allTools,
		tool_choice: "auto",
		temperature: 0.3, // Keep temperature low for better tool calling
	});

	const responseMessage = completion.choices[0].message;
	let response = responseMessage.content;

	// Handle tool calls if present
	if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
		console.log(`🔧 TOOL CALL DETECTED: ${responseMessage.tool_calls.length} tool(s) requested`);

		// Add the assistant's response with tool calls to the conversation
		messages.push(responseMessage);

		// Execute each tool call
		for (const toolCall of responseMessage.tool_calls) {
			const functionName = toolCall.function.name as keyof ReturnType<typeof getAllAvailableTools>;
			const allAvailable = getAllAvailableTools();
			const functionToCall = allAvailable[functionName as string];

			console.log(`⚙️  EXECUTING TOOL: ${functionName} (ID: ${toolCall.id})`);
			console.log(`📝 TOOL ARGS: ${toolCall.function.arguments}`);

			if (functionToCall) {
				try {
					const functionArgs = JSON.parse(toolCall.function.arguments);

					let functionResponse: string;

					// Handle different tool signatures
					if (functionName === "getCurrentWeather") {
						functionResponse = await functionToCall(
							functionArgs.location,
							functionArgs.unit
						);
					} else if (functionName === "getCurrentTime") {
						functionResponse = await functionToCall(functionArgs.timezone);
					} else if ((functionName as string).includes("::")) {
						const result = await functionToCall(functionArgs);
						functionResponse = typeof result === "string" ? result : JSON.stringify(result);
					} else {
						functionResponse = JSON.stringify({ error: "Unknown tool" });
					}

					// Add the tool response to the conversation
					messages.push({
						tool_call_id: toolCall.id,
						role: "tool",
						content: functionResponse,
					});

					console.log(`✅ TOOL SUCCESS: ${functionName} completed`);
					console.log(`📄 TOOL RESPONSE: ${functionResponse.substring(0, 100)}${functionResponse.length > 100 ? '...' : ''}`);

				} catch (error) {
					// Add error response if tool call fails
					messages.push({
						tool_call_id: toolCall.id,
						role: "tool",
						content: JSON.stringify({ error: "Tool execution failed" }),
					});

					console.error(`❌ TOOL FAILED: ${functionName} - ${error}`);
				}
			}
		}

		// Make a second completion call to get the final response
		console.log(`🤖 GENERATING FINAL RESPONSE: Processing tool results...`);

		const secondCompletion = await groq.chat.completions.create({
			model: "moonshotai/kimi-k2-instruct",
			messages,
			temperature: 0.3,
		});

		response = secondCompletion.choices[0].message.content;
		console.log(`🎉 FINAL RESPONSE GENERATED: ${response ? response.substring(0, 100) + (response.length > 100 ? '...' : '') : 'No response'}`);
	} else {
		console.log(`💬 NO TOOLS NEEDED: Direct response generated`);
	}
	console.timeEnd(
		"text completion " + request.headers.get("x-vercel-id") || "local"
	);

	if (!response) return new Response("Invalid response", { status: 500 });

	console.time(
		"cartesia request " + request.headers.get("x-vercel-id") || "local"
	);

	const voice = await fetch("https://api.cartesia.ai/tts/bytes", {
		method: "POST",
		headers: {
			"Cartesia-Version": "2024-06-30",
			"Content-Type": "application/json",
			"X-API-Key": process.env.CARTESIA_API_KEY!,
		},
		body: JSON.stringify({
			model_id: "sonic-turbo",
			transcript: response,
			voice: {
				mode: "id",
				id: "bf0a246a-8642-498a-9950-80c35e9276b5",
			},
			output_format: {
				container: "raw",
				encoding: "pcm_f32le",
				sample_rate: 24000,
			},
		}),
	});

	console.timeEnd(
		"cartesia request " + request.headers.get("x-vercel-id") || "local"
	);

	if (!voice.ok) {
		console.error(await voice.text());
		return new Response("Voice synthesis failed", { status: 500 });
	}

	console.time("stream " + request.headers.get("x-vercel-id") || "local");
	after(() => {
		console.timeEnd("stream " + request.headers.get("x-vercel-id") || "local");
	});

	return new Response(voice.body, {
		headers: {
			"X-Transcript": encodeURIComponent(transcript),
			"X-Response": encodeURIComponent(response),
		},
	});
}

async function location() {
	const headersList = await headers();

	const country = headersList.get("x-vercel-ip-country");
	const region = headersList.get("x-vercel-ip-country-region");
	const city = headersList.get("x-vercel-ip-city");

	if (!country || !region || !city) return "unknown";

	return `${city}, ${region}, ${country}`;
}

async function time() {
	const headersList = await headers();
	const timeZone = headersList.get("x-vercel-ip-timezone") || undefined;
	return new Date().toLocaleString("en-US", { timeZone });
}

async function getTranscript(input: string | File) {
	if (typeof input === "string") return input;

	try {
		const { text } = await groq.audio.transcriptions.create({
			file: input,
			model: "whisper-large-v3-turbo",
		});

		return text.trim() || null;
	} catch {
		return null; // Empty audio file
	}
}
